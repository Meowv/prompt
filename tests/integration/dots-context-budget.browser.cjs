const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const source = fs.readFileSync(path.join(__dirname, "..", "..", "prompt-enhancement.js"), "utf8");
function message(id, role, body) {
  const actions = role === "assistant"
    ? '<div class="message-inline-actions"><button data-action="reply">reply</button><button data-action="toggle-reaction-picker">react</button></div>' : "";
  return `<article class="message-row ${role === "user" ? "self" : ""}" data-message-id="${id}" ${role === "assistant" ? "data-dot-message" : ""}><div class="message-text">${body}</div>${actions}</article>`;
}
// Explicit integration entry point: run after combining the Dots adapter and budget change.
test("Dots 与上下文预算的合并契约", async (t) => {
  const browser = await chromium.launch({headless:true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH} : {})});
  async function pageFor(protocol, count, enabled, rows) {
    const page = await browser.newPage();
    await page.route("https://dots-budget.test/**", route => route.fulfill({contentType:"text/html",body:`<style>.composer-surface-chrome{height:150px}.ProseMirror{height:40px}.message-text{display:block}</style><main class="thread-pane"><div class="messaging-root"><div data-role="messages-scroll"><div class="message-list">${rows}</div></div></div><div class="composer-surface-chrome"><div class="ProseMirror" contenteditable="true"></div></div></main>`}));
    await page.goto("https://dots-budget.test/");
    await page.evaluate(({protocol,count,enabled}) => {
      localStorage.setItem("ax.promptEnhancer.config.v1", JSON.stringify({protocol,baseUrl:"https://example.test/v1",apiKey:"synthetic-key",model:"test-model",includeRecentContext:enabled,recentContextCount:count}));
      window.__sent=[];
      window.__codexSessionDeleteBridge=(route,payload) => {
        if(route==="/user-scripts/list")return {status:"ok",scripts:[]};
        window.__sent.push(JSON.parse(payload.body));
        return new Promise(()=>{});
      };
    },{protocol,count,enabled});
    await page.addScriptTag({content:source});
    await page.locator(".ProseMirror").fill("按刚才方案继续");
    return page;
  }
  async function send(page) {
    await page.getByRole("button",{name:"增强提示词",exact:true}).click();
    await page.waitForFunction(()=>window.__sent.length===1);
    return page.evaluate(()=>window.__sent[0]);
  }
  try {
    for(const protocol of ["openai","anthropic"]) for(const count of [2,4]) {
      await t.test(`${protocol}、配置${count}轮保留最近问答和截断标记`,async()=>{
        const rows=message("u1","user","old question")+message("a1","assistant","x".repeat(3500))+message("a2","assistant","y".repeat(3500))+message("u2","user","new question")+message("a3","assistant","latest known");
        const page=await pageFor(protocol,count,true,rows);
        try {
          const body=await send(page),payload=JSON.parse(body.messages.at(-1).content),history=payload.history;
          assert.equal(history.length,4);
          assert.equal(history.reduce((sum,item)=>sum+[...item.text].length,0),6000);
          assert.equal(history.at(-2).text,"new question");
          assert.equal(history.at(-1).text,"latest known");
          assert.equal(history[1].truncated,true);
          assert.ok(history[1].text.endsWith("y".repeat(3500)));
          const system=protocol==="anthropic"?body.system:body.messages[0].content;
          assert.match(system,/messages marked truncated/);
          assert.doesNotMatch(system,/latest known/);
          assert.doesNotMatch(await page.locator(".axpe-notice").innerText(),/未附带上文/);
          assert.doesNotMatch(await page.evaluate(()=>localStorage.getItem("ax.promptEnhancer.config.v1")),/old question|latest known/);
        } finally {await page.close();}
      });
    }
    await t.test("单轮连续回复的Emoji截断仍发送角色配对",async()=>{
      const page=await pageFor("openai",1,true,message("u","user","question")+message("a1","assistant","😀".repeat(3500))+message("a2","assistant","😀".repeat(3500)+"recent tail"));
      try {
        const history=JSON.parse((await send(page)).messages.at(-1).content).history;
        assert.equal(history.length,2);
        assert.equal(history.reduce((sum,item)=>sum+[...item.text].length,0),6000);
        assert.equal(history[0].text,"question");
        assert.equal(history[1].truncated,true);
        assert.ok(history[1].text.endsWith("recent tail"));
        assert.doesNotMatch(history[1].text,/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      } finally {await page.close();}
    });
    await t.test("关闭配置时超长Dots历史不进入请求",async()=>{
      const page=await pageFor("openai",4,false,message("u","user","private question")+message("a","assistant","x".repeat(7000)));
      try {assert.equal((await send(page)).messages.at(-1).content,"按刚才方案继续");} finally {await page.close();}
    });
  } finally {await browser.close();}
});
