const express = require("express");
const puppeteer = require("puppeteer");
const path = require("path");

const PORT = Number(process.env.PORT || 3000);
const GEMINI_URL = process.env.GEMINI_URL || "https://gemini.google.com/app";
const HEADLESS = process.env.HEADLESS
  ? process.env.HEADLESS === "true"
  : process.env.RENDER === "true";
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 120000);
const USER_DATA_DIR = process.env.USER_DATA_DIR || path.join(__dirname, ".chrome-profile");
const IS_RENDER = process.env.RENDER === "true";

const app = express();
app.use(express.json({ limit: "1mb" }));

let browser;
let page;
let queue = Promise.resolve();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(promise, timeoutMs, message) {
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId);
  }
}

async function waitForCondition(checker, timeoutMs, intervalMs, errorMessage) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const value = await checker();
    if (value) {
      return value;
    }
    await sleep(intervalMs);
  }

  throw new Error(errorMessage);
}

async function ensurePageReady() {
  if (!browser) {
    browser = await puppeteer.launch({
      headless: HEADLESS,
      userDataDir: USER_DATA_DIR,
      defaultViewport: null,
      args: [
        "--start-maximized",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        ...(IS_RENDER ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
      ],
    });
  }

  if (!page || page.isClosed()) {
    page = await browser.newPage();
  }

  page.setDefaultTimeout(REQUEST_TIMEOUT_MS);
  await page.goto(GEMINI_URL, { waitUntil: "domcontentloaded" });
  await page.bringToFront();

  return page;
}

async function isGeminiReady(activePage) {
  try {
    return await activePage.evaluate(() => {
      const composer =
        document.querySelector('div[contenteditable="true"][role="textbox"]') ||
        document.querySelector('rich-textarea div[contenteditable="true"]') ||
        document.querySelector('textarea');

      return Boolean(composer);
    });
  } catch {
    return false;
  }
}

async function waitUntilGeminiReady(activePage) {
  await waitForCondition(
    () => isGeminiReady(activePage),
    REQUEST_TIMEOUT_MS,
    1000,
    "Khong tim thay o nhap Gemini. Hay dang nhap va mo mot cuoc tro chuyen Gemini tren tab vua bat."
  );
}

async function getConversationTurns(activePage) {
  return activePage.evaluate(() => {
    const selectors = [
      'model-response',
      '[data-response-id]',
      '.model-response-text',
      'message-content',
    ];

    const elements = selectors.flatMap((selector) => Array.from(document.querySelectorAll(selector)));
    const unique = [];
    const seen = new Set();

    for (const element of elements) {
      const text = (element.innerText || element.textContent || "").trim();
      if (!text || seen.has(text)) {
        continue;
      }

      seen.add(text);
      unique.push(text);
    }

    return unique;
  });
}

async function typePrompt(activePage, prompt) {
  const composerHandle = await activePage.evaluateHandle(() => {
    return (
      document.querySelector('div[contenteditable="true"][role="textbox"]') ||
      document.querySelector('rich-textarea div[contenteditable="true"]') ||
      document.querySelector('textarea')
    );
  });

  const composer = composerHandle.asElement();
  if (!composer) {
    throw new Error("Khong tim thay o nhap prompt cua Gemini.");
  }

  await composer.click({ clickCount: 1 });
  await activePage.keyboard.down("Control");
  await activePage.keyboard.press("KeyA");
  await activePage.keyboard.up("Control");
  await activePage.keyboard.press("Backspace");
  await composer.type(prompt, { delay: 10 });
}

async function submitPrompt(activePage) {
  const sendButton = await activePage.$(
    'button[aria-label*="Send"], button[aria-label*="G\u1eedi"], button[data-test-id="send-button"]'
  );

  if (sendButton) {
    await sendButton.click();
    return;
  }

  await activePage.keyboard.press("Enter");
}

async function waitForFinalResponse(activePage, previousTurns) {
  const startedAt = Date.now();
  let lastText = "";
  let stableSince = 0;

  while (Date.now() - startedAt < REQUEST_TIMEOUT_MS) {
    const turns = await getConversationTurns(activePage);
    const newTurns = turns.filter((item) => !previousTurns.includes(item));
    const candidate = newTurns.at(-1) || "";

    if (candidate && candidate === lastText) {
      if (!stableSince) {
        stableSince = Date.now();
      }

      const loading = await activePage.evaluate(() => {
        return Boolean(
          document.querySelector('button[aria-label*="Stop"]') ||
          document.querySelector('button[aria-label*="D\u1eebng"]') ||
          document.querySelector('mat-progress-bar') ||
          document.querySelector('.loading-shimmer')
        );
      });

      if (!loading && Date.now() - stableSince > 2000) {
        return candidate;
      }
    } else if (candidate) {
      lastText = candidate;
      stableSince = 0;
    }

    await sleep(1500);
  }

  throw new Error("Gemini phan hoi qua lau hoac khong doc duoc noi dung tra ve.");
}

async function askGemini(prompt) {
  const activePage = await ensurePageReady();
  await waitUntilGeminiReady(activePage);

  const previousTurns = await getConversationTurns(activePage);
  await typePrompt(activePage, prompt);
  await submitPrompt(activePage);

  return waitForFinalResponse(activePage, previousTurns);
}

function enqueue(task) {
  const nextTask = queue.then(task, task);
  queue = nextTask.catch(() => {});
  return nextTask;
}

app.get("/health", async (_req, res) => {
  try {
    const activePage = await ensurePageReady();
    const ready = await isGeminiReady(activePage);

    res.json({
      ok: true,
      ready,
      geminiUrl: activePage.url(),
      headless: HEADLESS,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.post("/ask", async (req, res) => {
  const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";

  if (!prompt) {
    return res.status(400).json({
      ok: false,
      error: "Truong prompt la bat buoc.",
    });
  }

  try {
    const answer = await enqueue(() =>
      withTimeout(
        askGemini(prompt),
        REQUEST_TIMEOUT_MS + 5000,
        "Yeu cau bi timeout trong khi cho Gemini tra loi."
      )
    );

    return res.json({
      ok: true,
      prompt,
      answer,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.listen(PORT, "0.0.0.0", async () => {
  await ensurePageReady();
  console.log(`Gemini bridge listening on http://localhost:${PORT}`);
  console.log(`Da mo san tab Gemini: ${GEMINI_URL}`);
  console.log(
    HEADLESS
      ? "Dang chay headless. Neu can dang nhap Gemini tren server, ban se can session/cookie co san."
      : "Neu chua dang nhap, hay dang nhap tren cua so Chrome vua bat."
  );
});

process.on("SIGINT", async () => {
  if (browser) {
    await browser.close();
  }
  process.exit(0);
});
