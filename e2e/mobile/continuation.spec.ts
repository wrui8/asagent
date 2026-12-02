import { expect, test, type Page } from "@playwright/test";
import { USER } from "../helpers";

interface Turn {
  input: string;
  answer: string;
}

async function startConversation(page: Page, turns: Turn[], followupReplies: ("refused" | "lost")[] = []) {
  const id = "e2e-mobile-continuation";
  const collection = "/api/sessions";
  const detail = `${collection}/${id}`;
  const conversation = `#/sessions/${id}`;
  const title = "手机连续追问验证";
  const submissions: { path: string; input: string }[] = [];
  const staleDoneReads = new Set<number>();
  const runningReads = new Set<number>();
  const time = "2026-11-25T12:00:00";
  let started = 0;
  let completed = 0;
  let followups = 0;

  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, content-type, x-client",
  };
  await page.route((url) => url.pathname === "/api/profiles", (route) =>
    route.request().method() === "OPTIONS"
      ? route.fulfill({ status: 204, headers })
      : route.fulfill({ headers, json: [{ name: "assistant", description: "通用助手" }] }),
  );
  await page.route((url) => url.pathname === collection || url.pathname.startsWith(`${collection}/`), async (route) => {
    const url = new URL(route.request().url());
    const routePath = url.pathname;
    const method = route.request().method();
    const respond = (json: unknown, status = 200) => route.fulfill({ json, status, headers });
    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }

    if (method === "POST") {
      submissions.push({ path: routePath, input: route.request().postDataJSON().input });
      if (routePath !== (started ? `${detail}/continue` : collection)) {
        await respond({ code: "not_found", message: "会话不存在" }, 404);
      } else if (started > completed) {
        await respond({ code: "already_running", message: "会话正在运行" }, 409);
      } else {
        const reply = started ? followupReplies[followups++] : undefined;
        if (reply === "refused") {
          await respond({ code: "invalid_state", message: "此会话暂不可追问" }, 409);
        } else {
          started += 1;
          if (reply === "lost") await route.abort("failed");
          else await respond({ session_id: id, status: "queued" }, 202);
        }
      }
      return;
    }

    const isRunning = started > completed;
    const session = {
      session_id: id, profile: "assistant", title, created_at: time, updated_at: time,
      status: isRunning ? "running" : "done", step: completed, cost: 0,
      final_answer: isRunning ? null : turns[completed - 1]?.answer ?? null,
    };
    if (routePath === collection) {
      await respond(started ? [session] : []);
    } else if (routePath === detail) {
      if (started > 1 && isRunning && !staleDoneReads.has(started)) {
        // Immediately after 202, the read may still reflect the completed previous turn.
        staleDoneReads.add(started);
        await respond({ ...session, status: "done", final_answer: turns[completed - 1].answer });
      } else {
        if (isRunning) runningReads.add(started);
        await respond(session);
      }
    } else if (routePath === `${detail}/messages`) {
      await respond(turns.slice(0, started).flatMap(({ input, answer }, index) => [
        { role: "user", content: input },
        // A final is persisted as a message when the subsequent turn starts.
        ...(index + 1 < started ? [{ role: "assistant", content: answer }] : []),
      ]));
    } else if (routePath === `${detail}/events`) {
      const cursor = Number(url.searchParams.get("after_seq"));
      const events = turns.slice(0, started).flatMap(({ input, answer }, index) => [
        { seq: index * 2 + 1, type: "user_input", payload: { text: input, continuation: index > 0 } },
        ...(index < completed ? [
          { seq: index * 2 + 2, type: "final", payload: { text: answer, round_steps: 1, round_cost: 0 } },
        ] : []),
      ]);
      await respond(events.filter(({ seq }) => seq > cursor).map((event) => ({ ...event, ts: time, session_id: id })));
    } else if (routePath === `${detail}/approvals`) {
      await respond([]);
    } else {
      await respond({ code: "not_found", message: "会话不存在" }, 404);
    }
  });

  await page.goto("/");
  const ui = page.frameLocator("iframe");
  await ui.getByPlaceholder("wangrui").fill(USER.username);
  await ui.locator('input[type="password"]').fill(USER.password);
  await ui.locator('button[type="submit"]').click();
  await ui.locator(".page-head").getByRole("button", { name: "新建会话" }).click();
  await ui.locator("textarea").fill(turns[0].input);
  await ui.getByRole("button", { name: "开始运行" }).click();

  const head = ui.locator(".chat-head");
  const messages = ui.locator(".messages");
  const composer = ui.locator(".composer textarea");
  const replies = (answer: string) => messages.getByText(answer, { exact: true });
  const showCompleted = async (count: number) => {
    await expect.poll(() => runningReads.has(count), { message: `第 ${count} 轮应读取到运行状态` }).toBe(true);
    await expect(head.getByText("运行中", { exact: true })).toBeVisible();
    if (count > 1) await expect(replies(turns[0].answer).first()).toBeVisible();
    completed = count;
    await expect(head.getByText("完成", { exact: true })).toBeVisible();
    const answer = turns[count - 1].answer;
    await expect(replies(answer)).toHaveCount(turns.slice(0, count).filter((turn) => turn.answer === answer).length);
    await expect.poll(() => new URL(page.url()).hash).toBe(conversation);
  };
  await showCompleted(1);
  return { collection, detail, conversation, submissions, staleDoneReads, ui, messages, composer, replies, showCompleted };
}

test("手机追问沿用原会话，刷新后保留历史并可继续发送", async ({ page }) => {
  const repeatedAnswer = "核对结论：现有规则适用。";
  const turns = [
    { input: "请说明第一轮的结论。", answer: repeatedAnswer },
    { input: "第二轮，请核对结论是否变化。", answer: repeatedAnswer },
    { input: "刷新后，再核对第三轮。", answer: "第三轮结论：给出核对结果。" },
  ];
  const { collection, detail, conversation, submissions, staleDoneReads, ui, messages, composer, replies, showCompleted } =
    await startConversation(page, turns);

  await composer.fill(turns[1].input);
  const imeEnterNotCanceled = await composer.evaluate((element) => element.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", code: "Enter", isComposing: true, bubbles: true, cancelable: true,
  })));
  expect(imeEnterNotCanceled).toBe(true);
  await expect(composer).toHaveValue(turns[1].input);
  expect(submissions).toHaveLength(1);
  await composer.evaluate((element) => {
    for (let press = 0; press < 2; press += 1) {
      element.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", bubbles: true, cancelable: true,
      }));
    }
  });
  await showCompleted(2);
  const firstAnswer = replies(turns[0].answer).first();
  await firstAnswer.scrollIntoViewIfNeeded();
  await expect(firstAnswer).toBeInViewport();

  await page.reload();
  await expect.poll(() => new URL(page.url()).hash).toBe(conversation);
  await expect(replies(repeatedAnswer)).toHaveCount(2);
  await composer.fill(turns[2].input);
  await ui.getByRole("button", { name: "发送", exact: true }).click();
  await showCompleted(3);

  for (const { input } of turns) {
    await expect(messages.getByText(input, { exact: true })).toHaveCount(1);
  }
  await expect(messages.locator(".msg-ai .body > p")).toHaveText(turns.map(({ answer }) => answer));
  expect([...staleDoneReads]).toEqual([2, 3]);
  expect(submissions).toEqual([
    { path: collection, input: turns[0].input },
    { path: `${detail}/continue`, input: turns[1].input },
    { path: `${detail}/continue`, input: turns[2].input },
  ]);
});

test("追问明确被拒绝时保留草稿，响应丢失后核实已提交的追问", async ({ page }) => {
  const turns = [
    { input: "请给出初步结论。", answer: "初步结论：需要进一步核对。" },
    { input: "请补充核对结果。", answer: "已经核实：结论成立。" },
  ];
  const { collection, detail, submissions, ui, composer, replies, showCompleted } =
    await startConversation(page, turns, ["refused", "lost"]);
  const send = ui.getByRole("button", { name: "发送", exact: true });

  await composer.fill(turns[1].input);
  await send.click();
  await expect(ui.getByText("此会话暂不可追问", { exact: true })).toBeVisible();
  await expect(composer).toHaveValue(turns[1].input);
  await expect(send).toBeEnabled();

  await send.click();
  await showCompleted(2);
  await expect(composer).toHaveValue("");
  await expect(replies(turns[1].answer)).toHaveCount(1);
  expect(submissions).toEqual([
    { path: collection, input: turns[0].input },
    { path: `${detail}/continue`, input: turns[1].input },
    { path: `${detail}/continue`, input: turns[1].input },
  ]);
});
