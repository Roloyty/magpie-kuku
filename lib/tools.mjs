// SPDX-License-Identifier: AGPL-3.0-only
// Kuku has no native tool calling: the OpenAI `tools` a client sends are
// written into the prompt as a small text protocol, and the
// `<tool_call>{"name":…,"arguments":…}</tool_call>` blocks the reply writes
// are read back as OpenAI tool_calls. Streaming holds text from the first
// marker so no raw protocol ever reaches the client.
//
// The protocol, the streaming hold rule and the tolerant parser follow the
// Doubao Work plugin shipped with Magpie (`prompt.mjs`, MIT); see
// THIRD_PARTY_NOTICES.md.
import { randomUUID } from "node:crypto"

const OPEN = "<tool_call>"
const CLOSE = "</tool_call>"

export const PROTOCOL = [
  "你只是某个客户端应用背后的语言模型，只能输出文本：不能自己联网、搜索、读写文件或执行任何命令，也不要声称已经执行。",
  `需要执行动作时，只能输出一个或多个如下格式的调用块（标签与 JSON 必须完全一致）：\n${OPEN}{"name": "<工具名>", "arguments": {<参数>}}${CLOSE}`,
  "调用块之后不要再写任何内容；调用方会执行它们，并在下一条消息里把结果发给你。不需要动作时用普通文本回答，不要出现调用块。",
].join("\n\n")

// partText reads one message's content as plain text. Only text reaches
// Kuku, so non-text parts are named rather than silently dropped.
export function partText(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return typeof content === "object" ? JSON.stringify(content) : String(content)
  return content.map(p => {
    if (typeof p === "string") return p
    if (p?.type === "text" || p?.type === "input_text") return p.text ?? ""
    if (p?.type === "image_url" || p?.type === "input_image" || p?.type === "image") return "[图片已省略：本模型只接收文本]"
    if (p?.type === "file" || p?.type === "input_file") return "[文件已省略：本模型只接收文本]"
    return p?.text ?? (typeof p === "object" ? JSON.stringify(p) : String(p ?? ""))
  }).join("")
}

// toolLine writes one tool definition as the prompt shows it.
export function toolLine(t) {
  const f = t?.function ?? t
  if (!f?.name) return null
  const desc = String(f.description ?? "").trim()
  const params = f.parameters ? JSON.stringify(f.parameters) : "{}"
  return `## ${f.name}\n${desc ? desc + "\n" : ""}参数（JSON Schema）：${params}`
}

function callText(c) {
  const f = c?.function ?? c
  let args = f?.arguments ?? {}
  if (typeof args === "string") { try { args = JSON.parse(args || "{}") } catch {} }
  return OPEN + JSON.stringify({ name: f?.name, arguments: args }) + CLOSE
}

// toolChoice reads tool_choice into what the prompt asks of the model.
function toolChoice(body, names) {
  const c = body?.tool_choice
  if (c === "none") return { off: true }
  if (c === "required" || c === "any") return { must: true }
  const name = c?.function?.name ?? c?.name ?? c?.toolName
  if (name && names.includes(name)) return { must: true, only: name }
  return {}
}

// flatten writes an OpenAI chat request as one prompt for Kuku. Kuku keeps
// no state between calls (every request opens a new conversation), so the
// whole history — including tool calls and their results — is carried here.
export function flatten(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (!messages.length) throw new Error("messages 不能为空")
  const tools = (Array.isArray(body?.tools) ? body.tools : [])
    .map(t => ({ line: toolLine(t), name: (t?.function ?? t)?.name }))
    .filter(t => t.line && t.name)
  const ch = toolChoice(body, tools.map(t => t.name))
  const useTools = tools.length > 0 && !ch.off
  const out = []
  if (useTools) {
    out.push(PROTOCOL)
    if (ch.only) out.push(`本轮必须调用工具 ${ch.only}。`)
    else if (ch.must) out.push("本轮必须至少调用一个工具。")
  }
  const system = messages.filter(m => m?.role === "system" || m?.role === "developer")
    .map(m => partText(m.content).trim()).filter(Boolean)
  if (system.length) out.push("# 系统指令\n\n" + system.join("\n\n"))
  if (useTools) out.push("# 可用工具\n\n" + tools.map(t => t.line).join("\n\n"))
  const names = new Map()
  const turns = []
  for (const m of messages) {
    if (!m || m.role === "system" || m.role === "developer") continue
    if (m.role === "user") turns.push("[用户]\n" + partText(m.content))
    else if (m.role === "assistant") {
      const parts = []
      if (Array.isArray(m.content)) {
        // AI SDK 4.x style: tool calls and their results are content parts.
        const text = m.content.filter(p => typeof p === "string" || p?.type === "text" || p?.type === "input_text")
          .map(p => (typeof p === "string" ? p : p.text ?? "")).join("")
        if (text.trim()) parts.push(text)
        for (const p of m.content) {
          if (p?.type !== "tool-call" && p?.type !== "tool_use") continue
          const name = p.toolName ?? p.name
          if (!name) continue
          names.set(p.toolCallId ?? p.id, name)
          parts.push(callText({ function: { name, arguments: p.args ?? p.input ?? {} } }))
        }
      } else {
        const text = partText(m.content)
        if (text.trim()) parts.push(text)
      }
      for (const c of m.tool_calls ?? []) {
        names.set(c.id, c.function?.name ?? c.name)
        parts.push(callText(c))
      }
      if (parts.length) turns.push("[助手回复]\n" + parts.join("\n"))
    } else if (m.role === "tool" || m.role === "function") {
      const id = m.tool_call_id ?? m.toolCallId ?? m.content?.find?.(p => p?.toolCallId)?.toolCallId
      const n = m.name ?? names.get(id) ?? ""
      const content = Array.isArray(m.content)
        ? m.content.map(p => p?.type === "tool-result" || p?.type === "tool_result"
          ? partText(p.result?.content ?? p.output ?? p.result) : partText(p)).join("")
        : partText(m.content)
      turns.push(`[工具结果${n ? " · " + n : ""}]\n` + content)
    } else {
      throw new Error("不支持的消息角色")
    }
  }
  out.push("# 对话\n\n" + turns.join("\n\n"))
  out.push("现在直接写出下一条 [助手回复]，不要带 [助手回复] 标签。")
  return out.join("\n\n")
}

// ---- reading calls back -------------------------------------------------

// A reply may also write its calls as one JSON object in OpenAI's own wire
// shape, {"tool_calls":[{"name","arguments"}]}, on a line of its own and
// outside a code fence. It is told apart from prose by that position.
const JSON_KEY = '{"tool_calls"'
const JSON_AT = /(^|\n)[ \t]*\{\s*"tool_calls"\s*:/g

// run length of backticks starting at k, and where it ends
function run(text, k) {
  let n = 0
  while (text[k + n] === "`") n++
  return n
}

// Does a run of exactly n backticks still follow? An inline span only counts
// when it actually closes, the way CommonMark reads an unmatched run as
// literal text -- otherwise one stray backtick in prose would hide every real
// call written after it.
function closesLater(text, from, n) {
  for (let k = text.indexOf("`", from); k >= 0; ) {
    const m = run(text, k)
    if (m === n) return true
    k = text.indexOf("`", k + m)
  }
  return false
}

// inCode reports whether the character at `at` sits inside code the reply is
// showing rather than in prose it is writing. Both shapes count:
//
//   ``` fence ```    opened by 3+ backticks at the start of a line, closed by
//                    a run at least that long alone on its line
//   `inline span`    opened by any run not at the start of a line, closed by
//                    the next run of exactly the same length
//
// A fence and an inline span can contain each other's markers, so this is one
// left-to-right pass rather than two independent checks: `a ``` b` is inline
// code, and an inline span can never close a fence.
function inCode(text, at) {
  const end = Math.min(Math.max(at, 0), text.length)
  let fence = 0, inline = 0, i = 0, bol = 0
  while (i < end) {
    if (text[i] === "\n") { i++; bol = i; continue }
    if (text[i] !== "`") { i++; continue }
    const n = run(text, i)
    const atLineStart = /^[ \t]{0,3}$/.test(text.slice(bol, i))
    if (fence) {
      if (atLineStart && n >= fence) {
        const nl = text.indexOf("\n", i + n)
        const after = text.slice(i + n, nl < 0 ? text.length : nl)
        if (/^[ \t]*$/.test(after)) fence = 0
      }
    } else if (inline) {
      if (n === inline) inline = 0
    } else if (atLineStart && n >= 3) {
      fence = n
    } else if (closesLater(text, i + n, n)) {
      inline = n
    }
    i += n
  }
  return fence > 0 || inline > 0
}

function jsonStarts(text) {
  const out = []
  for (const m of text.matchAll(JSON_AT)) {
    const at = text.indexOf("{", m.index)
    if (!inCode(text, at)) out.push(at)
  }
  return out
}

function jsonEnd(v) {
  let depth = 0, str = false
  for (let k = 0; k < v.length; k++) {
    const c = v[k]
    if (str) { if (c === "\\") k++; else if (c === '"') str = false }
    else if (c === '"') str = true
    else if (c === "{" || c === "[") depth++
    else if (c === "}" || c === "]") { if (--depth === 0) return k + 1 }
  }
  return -1
}

function jsonCalls(v) {
  let f
  try { f = JSON.parse(v) } catch { return null }
  const list = f?.tool_calls
  if (!Array.isArray(list) || !list.length) return null
  const calls = []
  for (const e of list) {
    const fn = e?.function ?? e
    let args = fn?.arguments ?? {}
    if (typeof args === "string") { try { args = JSON.parse(args) } catch { return null } }
    const name = String(fn?.name ?? "").trim()
    if (!name || !args || typeof args !== "object" || Array.isArray(args)) return null
    calls.push({ name, arguments: JSON.stringify(args) })
  }
  return calls
}

// heldFrom is where the text stops being safe to show while it streams: the
// first marker, or a tail that could still become one. A marker inside a code
// fence is an example, not a call, so it is shown like any other prose and
// never starts the hold.
export function heldFrom(text) {
  let at = -1
  for (let k = text.indexOf(OPEN); k >= 0; k = text.indexOf(OPEN, k + OPEN.length)) {
    if (!inCode(text, k)) { at = k; break }
  }
  const j = jsonStarts(text)[0]
  if (j !== undefined && (at < 0 || j < at)) at = text.lastIndexOf("\n", j) + 1
  if (at >= 0) return at
  const nl = text.lastIndexOf("\n")
  const line = text.slice(nl + 1)
  const bare = line.replace(/\s+/g, "")
  if (bare && JSON_KEY.startsWith(bare) && !inCode(text, nl + 1)) return nl + 1
  for (let n = Math.min(OPEN.length - 1, text.length); n > 0; n--) {
    if (!OPEN.startsWith(text.slice(-n))) continue
    if (inCode(text, text.length - n)) continue
    return text.length - n
  }
  return text.length
}

function parseCall(raw) {
  const s = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
  let v
  try { v = JSON.parse(s) } catch { return null }
  if (Array.isArray(v)) v = v[0]
  const name = v?.name ?? v?.function?.name ?? v?.tool
  if (typeof name !== "string" || !name.trim()) return null
  let args = v.arguments ?? v.parameters ?? v.input ?? v.args ?? v.function?.arguments ?? {}
  if (typeof args === "string") { try { args = JSON.parse(args) } catch {} }
  return { name: name.trim(), arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) }
}

// parseReply splits a finished reply into its prose and its calls. A block the
// parser cannot read stays in the prose, so nothing the model wrote is
// lost; an unclosed last block is read to the end of the reply.
//
// A block inside a code fence is an example the reply is showing, not a call
// it is making: it stays in the prose byte for byte, so a model that quotes
// the protocol back at the user cannot make the client run anything it only
// described. Only a block written outside every fence is executed.
export function parseReply(text, newId = () => "call_" + randomUUID().replace(/-/g, "").slice(0, 24)) {
  const src = String(text ?? "")
  const calls = [], lifted = []
  let rest = "", i = 0
  while (i < src.length) {
    const at = src.indexOf(OPEN, i)
    if (at < 0) { rest += src.slice(i); break }
    if (inCode(src, at)) { rest += src.slice(i, at + OPEN.length); i = at + OPEN.length; continue }
    rest += src.slice(i, at)
    const end = src.indexOf(CLOSE, at + OPEN.length)
    const raw = src.slice(at + OPEN.length, end < 0 ? src.length : end)
    const call = parseCall(raw)
    if (call) calls.push({ id: newId(), type: "function", function: call })
    else rest += src.slice(at, end < 0 ? src.length : end + CLOSE.length)
    i = end < 0 ? src.length : end + CLOSE.length
  }
  for (const at of jsonStarts(rest).reverse()) {
    const end = jsonEnd(rest.slice(at))
    const got = end < 0 ? null : jsonCalls(rest.slice(at, at + end))
    if (!got) continue
    lifted.unshift(...got)
    rest = rest.slice(0, at) + rest.slice(at + end)
  }
  for (const c of lifted) calls.push({ id: newId(), type: "function", function: c })
  const raw = calls.length ? rest.replace(/```[a-z]*\s*```/gi, "") : rest
  return { text: calls.length ? raw.trim() : raw, calls, raw }
}

// Streamer turns successive reads of a growing reply into text deltas, and
// keeps everything from the first call marker back until the reply ends.
export class Streamer {
  constructor() { this.text = ""; this.shown = 0 }
  push(delta) {
    this.text += delta
    const upto = heldFrom(this.text)
    if (upto <= this.shown) return ""
    const out = this.text.slice(this.shown, upto)
    this.shown = upto
    return out
  }
  // finish gives the text still unsent plus the calls. What was shown stops
  // before the first call, so the prose with calls taken out still starts
  // with it.
  finish(final = this.text) {
    const p = parseReply(final)
    const shown = this.text.slice(0, this.shown)
    let content = p.raw.startsWith(shown) ? p.raw.slice(shown.length) : ""
    if (p.calls.length) content = content.replace(/```[a-z]*\s*```/gi, "").trim()
    return { content, calls: p.calls }
  }
}