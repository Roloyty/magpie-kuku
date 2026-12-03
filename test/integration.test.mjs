// End-to-end through the plugin's own provider hooks: the OpenAI request a
// Magpie client sends is answered by the plugin's fetch, with the upstream
// (kuku.baidu.com) replaced by a local stub. Nothing here touches a real
// account, a real cookie or the network.
import test from "node:test"
import assert from "node:assert/strict"
import { KukuAuthPlugin } from "../index.mjs"

const enc = new TextEncoder()
const sse = (events) => new ReadableStream({
  start(c) { for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\r\n\r\n`)); c.close() },
})

// upstream answers every Kuku endpoint the plugin calls, in order
function stubUpstream(replyText) {
  const seen = []
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname
    seen.push({ path, body: init.body ? JSON.parse(init.body) : null })
    if (path === "/api/genflowpro/common/userreport")
      return Response.json({ errno: 0, data: { bdstoken: "bt", uinfo: "ui", uk: "42", uname: "stub" } })
    if (path === "/wenchain/genflowpro/model/list")
      return Response.json({ errno: 0, data: { list: [{ model_name: "kuku-x", model_display_name: "Kuku X" }] } })
    if (path === "/wenchain/genflowpro/sendmsg")
      return Response.json({ status: { code: 0 }, data: { session_id: "s1", reply_id: "r1" } })
    if (path === "/wenchain/genflowpro/sse/getchatcontent") {
      return new Response(sse([{ type: "TEXT_BLOCK_DELTA", data: { delta: replyText } }, { type: "REPLY_END", data: {} }]),
        { headers: { "Content-Type": "text/event-stream" } })
    }
    return Response.json({ errno: 0 })
  }
  return { fetch, seen }
}

async function call({ replyText, body, stream }) {
  const stub = stubUpstream(replyText)
  const saved = globalThis.fetch
  globalThis.fetch = stub.fetch
  try {
    const hooks = await KukuAuthPlugin({ client: {} })
    const loader = await hooks.auth.loader(async () => ({ access: JSON.stringify({ BDUSS: "stub-bduss" }) }))
    const payload = { ...body, model: "kuku-x", ...(stream ? { stream: true } : {}) }
    const res = await loader.fetch("https://kuku.baidu.com/v1/chat/completions", { method: "POST", body: JSON.stringify(payload) })
    assert.equal(res.status, 200)
    return { res, stub, hooks }
  } finally { globalThis.fetch = saved }
}

const TOOLS = [{ type: "function", function: { name: "get_time", description: "取当前时间",
  parameters: { type: "object", properties: { tz: { type: "string" } } } } }]

test("a tool-using turn is answered with tool_calls, and tools never become upstream JSON fields", async () => {
  const { res, stub } = await call({ replyText: '<tool_call>{"name":"get_time","arguments":{"tz":"Asia/Shanghai"}}</tool_call>',
    body: { messages: [{ role: "user", content: "现在几点？" }], tools: TOOLS, tool_choice: "auto" } })
  const json = await res.json()
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "get_time")
  assert.equal(json.choices[0].message.tool_calls[0].function.arguments, '{"tz":"Asia/Shanghai"}')
  const send = stub.seen.find(x => x.path === "/wenchain/genflowpro/sendmsg")
  assert.match(send.body.data.text, /## get_time/)
  assert.equal("tools" in send.body.data, false)
  assert.equal("tool_choice" in send.body.data, false)
})

test("the tool result of the previous turn reaches upstream as transcript, and the final turn answers in text", async () => {
  const { res, stub } = await call({ replyText: "现在是 09:30。", body: {
    messages: [
      { role: "user", content: "现在几点？" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: '{"tz":"Asia/Shanghai"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "09:30" },
      { role: "user", content: "用一句话总结" },
    ], tools: TOOLS } })
  const json = await res.json()
  assert.equal(json.choices[0].finish_reason, "stop")
  assert.equal(json.choices[0].message.content, "现在是 09:30。")
  const text = stub.seen.find(x => x.path === "/wenchain/genflowpro/sendmsg").body.data.text
  assert.match(text, /<tool_call>\{"name":"get_time","arguments":\{"tz":"Asia\/Shanghai"\}\}<\/tool_call>/)
  assert.match(text, /\[工具结果 · get_time\]\n09:30/)
})

test("streamed tool call arrives as one tool_calls delta and no marker leaks", async () => {
  const { res } = await call({ stream: true, replyText: '查一下\n<tool_call>{"name":"get_time","arguments":{}}</tool_call>',
    body: { messages: [{ role: "user", content: "hi" }], tools: TOOLS } })
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const out = await res.text()
  assert.match(out, /"content":"查一下\\n"/)
  assert.match(out, /"tool_calls":\[\{"index":0,"id":"[^"]+","type":"function","function":\{"name":"get_time","arguments":"\{\}"\}\}\]/)
  assert.match(out, /"finish_reason":"tool_calls"/)
  assert.doesNotMatch(out, /<tool_call>/)
})

test("model catalogue advertises tool calling for every listed model", async () => {
  const { hooks } = await call({ replyText: "ok", body: { messages: [{ role: "user", content: "hi" }] } })
  const saved = globalThis.fetch
  const stub = stubUpstream("ok"); globalThis.fetch = stub.fetch
  try {
    const models = await hooks.provider.models({ id: "kuku", models: {} },
      { auth: { access: JSON.stringify({ BDUSS: "stub-bduss" }) } })
    const m = models["kuku-x"]
    assert.equal(m.capabilities.toolcall, true)
    assert.equal(m.capabilities.attachment, false)
    assert.equal(m.api.url, "https://kuku.baidu.com/v1")
  } finally { globalThis.fetch = saved }
})