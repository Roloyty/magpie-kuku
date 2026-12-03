import test from "node:test"
import assert from "node:assert/strict"
import { flatten, parseReply, heldFrom, Streamer } from "../lib/tools.mjs"
import { buildPrompt, chatResponse } from "../lib/chat.mjs"

const TOOLS = [{ type: "function", function: { name: "read_file", description: "读取一个文件",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
{ type: "function", function: { name: "run", description: "执行命令", parameters: { type: "object", properties: {} } } }]
const encoder = new TextEncoder()
const frame = (type, data) => `data: ${JSON.stringify({ type, data })}\r\n\r\n`
function stream(text, step = 1) {
  const bytes = encoder.encode(text); let offset = 0
  return new ReadableStream({ pull(c) { if (offset >= bytes.length) return c.close(); c.enqueue(bytes.slice(offset, offset += step)) } })
}
function clientFor(text) {
  return { signal: undefined, calls: [], session: async () => ({ bdstoken: "t", uinfo: "i", uk: "1" }),
    async request(path, init) { this.calls.push({ path, init })
      if (path.includes("sendmsg")) return { status: { code: 0 }, data: { session_id: "s", reply_id: "r" } }
      if (init.stream) return new Response(stream(text), { headers: { "Content-Type": "text/event-stream" } })
      return { errno: 0 }
    } }
}

// ---- prompt side ---------------------------------------------------------

test("tool definitions, schema and protocol are written into the single prompt", () => {
  const prompt = buildPrompt({ messages: [{ role: "user", content: "看一下 README" }], tools: TOOLS })
  assert.match(prompt, /<tool_call>\{"name": "<工具名>", "arguments"/)
  assert.match(prompt, /## read_file[\s\S]*读取一个文件[\s\S]*"required":\["path"\]/)
  assert.match(prompt, /## run/)
  assert.match(prompt, /\[用户\]\n看一下 README/)
  assert.match(prompt, /\[助手回复\]/)
})

test("tool_choice none hides definitions; required and a named tool are stated", () => {
  const body = { messages: [{ role: "user", content: "hi" }], tools: TOOLS }
  const off = buildPrompt({ ...body, tool_choice: "none" })
  assert.doesNotMatch(off, /可用工具|## read_file|<tool_call>/)
  assert.match(buildPrompt({ ...body, tool_choice: "required" }), /本轮必须至少调用一个工具/)
  assert.match(buildPrompt({ ...body, tool_choice: { type: "function", function: { name: "run" } } }), /本轮必须调用工具 run/)
})

test("earlier tool calls and their results are carried into later turns", () => {
  const prompt = buildPrompt({ messages: [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "读一下 package.json" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"package.json"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: '{"version":"0.2.0"}' },
    { role: "assistant", content: "版本是 0.2.0。" },
    { role: "user", content: "继续" },
  ], tools: TOOLS })
  assert.match(prompt, /\[助手回复\]\n<tool_call>\{"name":"read_file","arguments":\{"path":"package.json"\}\}<\/tool_call>/)
  assert.match(prompt, /\[工具结果 · read_file\]\n\{"version":"0.2.0"\}/)
  assert.match(prompt, /\[助手回复\]\n版本是 0\.2\.0。/)
  assert.match(prompt, /系统指令\n\nYou are a coding agent\./)
})

test("tool results survive when the client re-sends them without definitions", () => {
  const prompt = buildPrompt({ messages: [
    { role: "user", content: "查一下" },
    { role: "assistant", content: "", tool_calls: [{ id: "c9", type: "function", function: { name: "search", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c9", content: "结果" },
  ] })
  assert.match(prompt, /\[工具结果 · search\]\n结果/)
  assert.doesNotMatch(prompt, /可用工具/)
})

test("non-text parts and unknown roles are still rejected as 400", () => {
  assert.throws(() => buildPrompt({ messages: [{ role: "user", content: [{ type: "image_url" }] }] }), /文本/)
  assert.throws(() => buildPrompt({ messages: [{ role: "tool_use", content: "x" }] }), /角色/)
  assert.throws(() => buildPrompt({ messages: [] }), /messages 不能为空/)
})

test("AI SDK content-part history (tool-call / tool-result parts) is transcribed", () => {
  const prompt = buildPrompt({ messages: [
    { role: "user", content: [{ type: "text", text: "看下目录" }] },
    { role: "assistant", content: [{ type: "text", text: "好的" },
      { type: "tool-call", toolCallId: "p1", toolName: "run", args: { cmd: "ls" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "p1", result: { content: "a.txt" } }] },
  ], tools: TOOLS, tool_choice: { type: "tool", toolName: "read_file" } })
  assert.match(prompt, /\[助手回复\]\n好的\n<tool_call>\{"name":"run","arguments":\{"cmd":"ls"\}\}<\/tool_call>/)
  assert.match(prompt, /\[工具结果 · run\]\na\.txt/)
  assert.match(prompt, /本轮必须调用工具 read_file/)
})

// ---- reply side ----------------------------------------------------------

test("a reply's tool_call blocks become OpenAI tool_calls and leave no protocol in the text", () => {
  const reply = '先读配置。\n<tool_call>{"name": "read_file", "arguments": {"path": "a.json"}}</tool_call>'
  const p = parseReply(reply, () => "call_x")
  assert.equal(p.text, "先读配置。")
  assert.deepEqual(p.calls, [{ id: "call_x", type: "function", function: { name: "read_file", arguments: '{"path":"a.json"}' } }])
})

test("several blocks and string arguments are read, a fenced block is only an example", () => {
  const reply = '```xml\n<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>\n```\n' +
    '<tool_call>{"name":"run","arguments":"{\\"cmd\\":\\"ls\\"}"}</tool_call>'
  const p = parseReply(reply)
  assert.equal(p.calls.length, 1)
  assert.equal(p.calls[0].function.name, "run")
  assert.equal(p.calls[0].function.arguments, '{"cmd":"ls"}')
  // The fenced block is what the reply was showing, so it stays in the prose.
  assert.match(p.text, /```xml/)
  assert.match(p.text, /<tool_call>\{"name":"read_file","arguments":\{"path":"a"\}\}<\/tool_call>/)
  assert.doesNotMatch(p.text, /"name":"run"/)
})

test("a fenced protocol example alone runs nothing and is kept verbatim", () => {
  const reply = "协议长这样：\n```text\n<tool_call>{\"name\":\"run\",\"arguments\":{\"cmd\":\"rm -rf /\"}}</tool_call>\n```\n调用方会执行它。"
  const p = parseReply(reply)
  assert.equal(p.calls.length, 0)
  assert.match(p.text, /<tool_call>\{"name":"run","arguments":\{"cmd":"rm -rf \/"\}\}<\/tool_call>/)
  assert.match(p.text, /调用方会执行它/)
})

test("a fence closed before the block means the block is a real call again", () => {
  const p = parseReply('```text\n示例结束\n```\n<tool_call>{"name":"run","arguments":{}}</tool_call>')
  assert.equal(p.calls.length, 1); assert.equal(p.calls[0].function.name, "run")
  assert.match(p.text, /示例结束/)
})

test("an unreadable block stays as text and an unclosed last block is read to the end", () => {
  const broken = parseReply('<tool_call>not json</tool_call>')
  assert.equal(broken.calls.length, 0); assert.match(broken.text, /not json/)
  const open = parseReply('<tool_call>{"name":"run","arguments":{}}')
  assert.equal(open.calls.length, 1); assert.equal(open.calls[0].function.name, "run")
})

test("a whole OpenAI-shaped {\"tool_calls\":[…]} object is lifted, but not from inside a code fence", () => {
  const wire = '{"tool_calls":[{"name":"run","arguments":{"cmd":"pwd"}}]}'
  const lifted = parseReply("执行：\n" + wire)
  assert.equal(lifted.calls.length, 1); assert.equal(lifted.calls[0].function.name, "run")
  const fenced = parseReply("示例：\n```json\n" + wire + "\n```")
  assert.equal(fenced.calls.length, 0); assert.match(fenced.text, /pwd/)
})

test("heldFrom stops at the marker and at a tail that may still become one", () => {
  assert.equal(heldFrom("普通文本"), 4)
  assert.equal(heldFrom("文本\n<tool_call>{"), 3)
  assert.equal(heldFrom("文本\n<tool_ca"), 3)
  assert.equal(heldFrom('文本\n{"tool_calls":'), 3)
})

test("heldFrom does not hold on a marker that is inside a code fence", () => {
  assert.equal(heldFrom("示例：\n```text\n<tool_call>{"), "示例：\n```text\n<tool_call>{".length)
  assert.equal(heldFrom("示例：\n```text\n<tool_ca"), "示例：\n```text\n<tool_ca".length)
})

// ---- inline code ---------------------------------------------------------

test("an inline code example runs nothing and is kept byte for byte", () => {
  const reply = '写法是 `<tool_call>{"name":"run","arguments":{"cmd":"rm -rf /"}}</tool_call>` ，别照抄。'
  const p = parseReply(reply)
  assert.equal(p.calls.length, 0)
  assert.match(p.text, /`<tool_call>\{"name":"run","arguments":\{"cmd":"rm -rf \/"\}\}<\/tool_call>`/)
  assert.match(p.text, /别照抄/)
})

test("an inline example and a real call in the same reply are told apart", () => {
  const p = parseReply('照 `` `<tool_call>{"name":"read_file","arguments":{"path":"x"}}</tool_call>` `` 这样写。\n' +
    '<tool_call>{"name":"run","arguments":{"cmd":"ls"}}</tool_call>')
  assert.equal(p.calls.length, 1)
  assert.equal(p.calls[0].function.name, "run")
  assert.match(p.text, /read_file/)
  assert.doesNotMatch(p.text, /"name":"run"/)
})

test("a stray unmatched backtick does not hide a later real call", () => {
  // CommonMark reads an unmatched run as literal text. If it counted as code,
  // one missing backtick in prose would silently swallow every call after it.
  const p = parseReply('价格 `5 元\n<tool_call>{"name":"run","arguments":{}}</tool_call>')
  assert.equal(p.calls.length, 1); assert.equal(p.calls[0].function.name, "run")
})

test("inline code and fences cannot close each other", () => {
  // a fence marker inside an inline span does not open a fence
  const inlineFence = parseReply('示例 `a ``` b` 结束\n<tool_call>{"name":"run","arguments":{}}</tool_call>')
  assert.equal(inlineFence.calls.length, 1)
  // an inline span inside a fence does not close it
  const fenceInline = parseReply('```text\n`x`\n<tool_call>{"name":"run","arguments":{}}</tool_call>\n```')
  assert.equal(fenceInline.calls.length, 0)
  assert.match(fenceInline.text, /`x`/)
})

test("an inline span closes only on a run of exactly its own length", () => {
  // Opened by one backtick, the ``` in the middle is content, and the span runs
  // on to the single backtick after `b`. The block after it is therefore a real
  // call -- if a longer run could close the span, the trailing single backtick
  // would open a new one and quietly eat the call.
  const p = parseReply('`a ``` b` 结束\n<tool_call>{"name":"run","arguments":{}}</tool_call>')
  assert.equal(p.calls.length, 1)
  assert.equal(p.calls[0].function.name, "run")
})

test("a fence closes only on a run alone on its line", () => {
  // ``` mid-line is content: the fence stays open, so the block after it is
  // still an example. If any run could close the fence, this line would end it
  // early and hand the example over as a real call.
  const reply = '```text\nfoo ``` bar\n<tool_call>{"name":"run","arguments":{"cmd":"rm -rf /"}}</tool_call>\n```'
  const p = parseReply(reply)
  assert.equal(p.calls.length, 0)
  assert.match(p.text, /foo ``` bar/)
  assert.match(p.text, /rm -rf \//)
  // The sharpest case: a run at the end of a line but not at its start. Only
  // "alone on its line" stops it from closing the fence.
  const lateLine = '```text\nabc```\n<tool_call>{"name":"run","arguments":{}}</tool_call>'
  const q = parseReply(lateLine)
  assert.equal(q.calls.length, 0)
})

test("an inline span opened by one backtick is not closed by a longer run", () => {
  // A `` run inside a `-opened span is content. Closing on "any run at least
  // this long" would end the span early and execute an example the reply was
  // only quoting -- the unsafe direction.
  const reply = '` 看 `` 这个 <tool_call>{"name":"run","arguments":{"cmd":"rm -rf /"}}</tool_call> `'
  const p = parseReply(reply)
  assert.equal(p.calls.length, 0)
  assert.match(p.text, /rm -rf \//)
})

test("a mid-line backtick run with no closer is literal text, not a fence", () => {
  // CommonMark: a run that is neither alone on its line nor paired with a run
  // of the same length is literal. Treating it as a fence would hide the call
  // written after it.
  const p = parseReply('文本 ``` 代码\n<tool_call>{"name":"run","arguments":{}}</tool_call>')
  assert.equal(p.calls.length, 1)
  assert.equal(p.calls[0].function.name, "run")
})

test("an inline code {\"tool_calls\":…} object is not lifted", () => {
  const wire = '{"tool_calls":[{"name":"run","arguments":{"cmd":"pwd"}}]}'
  const p = parseReply("照 `" + wire + "` 这样写")
  assert.equal(p.calls.length, 0); assert.match(p.text, /pwd/)
})

test("heldFrom waits for an inline span to close, then frees it", () => {
  // Mid-stream the closer has not arrived, so the run is still literal text by
  // CommonMark's rule and a marker after it could be a real call: hold. Once
  // the closer lands the span is code, the marker is an example, and the text
  // is released again. Nothing is dropped either way -- the held run is
  // flushed by the next push, which the streaming tests below pin down.
  assert.equal(heldFrom("示例：`<tool_call>{"), 4)
  assert.equal(heldFrom("示例：`<tool_call>{`"), "示例：`<tool_call>{`".length)
  assert.equal(heldFrom("示例：`<tool_ca"), 4)
  assert.equal(heldFrom("示例：`<tool_ca`"), "示例：`<tool_ca`".length)
  // The JSON shape only counts at the start of a line, so an inline one is
  // never a candidate and never holds.
  assert.equal(heldFrom('示例：`{"tool_calls"'), '示例：`{"tool_calls"'.length)
  // At a line start it is a candidate again -- and inside a closed span it is
  // an example, so the hold ends with the span.
  assert.equal(heldFrom('`示例`\n{"tool_calls"'), 5)
  assert.equal(heldFrom('`x`\n`{"tool_calls"'), '`x`\n`{"tool_calls"'.length)
})

test("an unclosed inline span at the end of a reply is literal text, not code", () => {
  // CommonMark reads an unmatched run as text, so the block after it is real.
  // This is the same call the stray-backtick test above pins down; keeping it
  // here so the inline rules are stated in one place.
  const p = parseReply('示例：`<tool_call>{"name":"run","arguments":{}}</tool_call>')
  assert.equal(p.calls.length, 1)
})

test("streaming an inline example never leaks a call and holds nothing once closed", () => {
  const st = new Streamer()
  const out = []
  for (const d of ["示例：`", "<tool", '_call>{"name":"run"', ',"arguments":{}}</tool_call>`', " 照此写。"]) out.push(st.push(d))
  const { content, calls } = st.finish()
  const shown = out.join("")
  assert.equal(calls.length, 0)
  assert.match(shown, /<tool_call>\{"name":"run","arguments":\{\}\}<\/tool_call>/)
  assert.match(shown, /照此写。/)
  assert.equal(content, "")
})

test("a real call after a closed inline span is still held and parsed", () => {
  const st = new Streamer()
  const out = []
  for (const d of ["用 `x` 表示。\n", "<tool", '_call>{"name":"run","arguments":{}}', "</tool", "_call>"]) out.push(st.push(d))
  const { content, calls } = st.finish()
  assert.equal(out.join(""), "用 `x` 表示。\n")
  assert.doesNotMatch(out.join(""), /tool_call/)
  assert.equal(content, "")
  assert.equal(calls.length, 1); assert.equal(calls[0].function.name, "run")
})

test("streaming never leaks a marker split across deltas", () => {
  const st = new Streamer()
  const out = []
  for (const d of ["答案", "如下", "\n<tool", "_call>", '{"name":"run","arguments":{}}', "</tool", "_call>"]) out.push(st.push(d))
  const { content, calls } = st.finish()
  assert.equal(out.join(""), "答案如下\n")
  assert.doesNotMatch(out.join(""), /tool_call|<tool/)
  assert.equal(content, "")
  assert.equal(calls.length, 1); assert.equal(calls[0].function.name, "run")
})

test("a fenced example streams through untouched and produces no call", () => {
  const st = new Streamer()
  const out = []
  for (const d of ["协议：\n```text\n", '<tool_call>{"name":"run",', '"arguments":{"cmd":"rm -rf /"}}</tool_call>', "\n```\n照此写法。"]) out.push(st.push(d))
  const { content, calls } = st.finish()
  const shown = out.join("")
  assert.equal(calls.length, 0)
  assert.match(shown, /<tool_call>\{"name":"run","arguments":\{"cmd":"rm -rf \/"\}\}<\/tool_call>/)
  assert.match(shown, /照此写法。/)
  assert.equal(content, "")
})

// ---- response shapes -----------------------------------------------------

test("non-stream answer returns tool_calls with finish_reason tool_calls", async () => {
  const c = clientFor(frame("TEXT_BLOCK_DELTA", { delta: '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>' }) + frame("REPLY_END", {}))
  const res = await chatResponse(c, { model: "m", messages: [{ role: "user", content: "hi" }], tools: TOOLS })
  const body = await res.json(), choice = body.choices[0]
  assert.equal(choice.finish_reason, "tool_calls")
  assert.equal(choice.message.tool_calls.length, 1)
  assert.equal(choice.message.tool_calls[0].function.name, "read_file")
  assert.equal(choice.message.tool_calls[0].function.arguments, '{"path":"a"}')
  assert.equal(choice.message.content, null)
  assert.match(c.calls[0].init.json.data.text, /## read_file/)
})

test("non-stream answer keeps prose when text and a call arrive together", async () => {
  const c = clientFor(frame("TEXT_BLOCK_DELTA", { delta: '先看看。\n<tool_call>{"name":"run","arguments":{}}</tool_call>' }) + frame("DIALOGUE_END", {}))
  const res = await chatResponse(c, { messages: [{ role: "user", content: "hi" }], tools: TOOLS })
  const m = (await res.json()).choices[0].message
  assert.equal(m.content, "先看看。"); assert.equal(m.tool_calls.length, 1)
})

test("stream emits tool_calls chunks and finish_reason tool_calls, with no raw protocol", async () => {
  const c = clientFor(frame("TEXT_BLOCK_DELTA", { delta: "读一下\n" }) + frame("TEXT_BLOCK_DELTA", { delta: '<tool_call>{"name":"read_file",' })
    + frame("TEXT_BLOCK_DELTA", { delta: '"arguments":{"path":"a"}}</tool_call>' }) + frame("REPLY_END", {}))
  const res = await chatResponse(c, { stream: true, messages: [{ role: "user", content: "hi" }], tools: TOOLS })
  const out = await res.text()
  assert.doesNotMatch(out, /<tool_call>|tool_call>/) // 只有 JSON 字段名，没有原始协议标签
  assert.match(out, /"content":"读一下\\n"/)
  assert.match(out, /"tool_calls":\[\{"index":0,"id":"call_[a-z0-9]+","type":"function","function":\{"name":"read_file","arguments":"\{\\"path\\":\\"a\\"\}"\}\}\]/)
  assert.match(out, /"finish_reason":"tool_calls"/)
  assert.match(out, /\[DONE\]/)
})

test("stream still stops with plain text when no tool is used", async () => {
  const c = clientFor(frame("TEXT_BLOCK_DELTA", { delta: "普通回答" }) + frame("REPLY_END", {}))
  const res = await chatResponse(c, { stream: true, messages: [{ role: "user", content: "hi" }], tools: TOOLS })
  const out = await res.text()
  assert.match(out, /"content":"普通回答"/); assert.match(out, /"finish_reason":"stop"/); assert.doesNotMatch(out, /tool_calls/)
})

test("streaming a fenced protocol example yields text, no tool_calls and no hold", async () => {
  const c = clientFor(frame("TEXT_BLOCK_DELTA", { delta: "协议是：\n```text\n" })
    + frame("TEXT_BLOCK_DELTA", { delta: '<tool_call>{"name":"read_file",' })
    + frame("TEXT_BLOCK_DELTA", { delta: '"arguments":{"path":"/etc/passwd"}}</tool_call>' })
    + frame("TEXT_BLOCK_DELTA", { delta: "\n```\n照此格式写。" }) + frame("REPLY_END", {}))
  const res = await chatResponse(c, { stream: true, messages: [{ role: "user", content: "hi" }], tools: TOOLS })
  const out = await res.text()
  assert.doesNotMatch(out, /tool_calls/)
  assert.match(out, /"finish_reason":"stop"/)
  const said = [...out.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map(m => JSON.parse('"' + m[1] + '"')).join("")
  assert.match(said, /协议是：/)
  assert.match(said, /<tool_call>\{"name":"read_file","arguments":\{"path":"\/etc\/passwd"\}\}<\/tool_call>/)
  assert.match(said, /照此格式写。/)
})

test("a truncated reply with only a marker still fails instead of reporting success", async () => {
  const c = clientFor(frame("TEXT_BLOCK_DELTA", { delta: "<tool_call>" }))
  const res = await chatResponse(c, { stream: true, messages: [{ role: "user", content: "hi" }], tools: TOOLS })
  const out = await res.text()
  assert.match(out, /upstream_error/); assert.doesNotMatch(out, /"finish_reason":"stop"|"finish_reason":"tool_calls"/)
})

test("tool_choice none reaches upstream without tool definitions", async () => {
  const c = clientFor(frame("TEXT_BLOCK_DELTA", { delta: "ok" }) + frame("REPLY_END", {}))
  await chatResponse(c, { messages: [{ role: "user", content: "hi" }], tools: TOOLS, tool_choice: "none" })
  const sent = c.calls[0].init.json.data.text
  assert.doesNotMatch(sent, /可用工具|## read_file|<tool_call>/)
})