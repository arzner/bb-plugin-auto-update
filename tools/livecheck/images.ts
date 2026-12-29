// Marketplace screenshots and repository images, captured from the live
// check's own throwaway bbs. Each frame's text is checked for private values
// (machine, user, home and temporary paths) before it is written; that check
// reads text, not pixels, so look at every image before committing it.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { chromium, type Page } from "playwright-core";

type Clip = { x: number; y: number; width: number; height: number };
const VIEWPORT = { width: 1440, height: 900 };

export interface ImageOptions {
  root: string;
  /** Base URLs of the two throwaway bbs. */
  updates: string;
  self: string;
  cli: (...args: string[]) => Promise<string>;
  log: (line: string) => void;
}

export async function captureImages(options: ImageOptions): Promise<void> {
  const secrets = [hostname(), userInfo().username, homedir(), tmpdir(), "/tmp/"].filter((value) => value.length >= 4);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome" });
  const open = async (scale = 1) =>
    (await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: scale, colorScheme: "light", locale: "en-US" })).newPage();
  const save = (path: string, png: Buffer) => {
    writeFileSync(join(options.root, path), png);
    options.log(`${path} (${Math.round(png.length / 1024)} KB)`);
  };
  const shoot = async (page: Page, path: string, clip?: Clip): Promise<Buffer> => {
    await page.mouse.move(VIEWPORT.width - 2, VIEWPORT.height - 2);
    await page.waitForTimeout(800);
    const text = await page.evaluate(() =>
      [document.title, document.body.innerText, ...[...document.querySelectorAll("input, textarea")].map((field) => (field as HTMLInputElement).value)].join("\n"),
    );
    const found = secrets.filter((secret) => text.toLowerCase().includes(secret.toLowerCase()));
    if (found.length > 0) throw new Error(`${path} would show ${found.length} private value(s); not written`);
    const png = await page.screenshot(clip === undefined ? {} : { clip });
    save(path, png);
    return png;
  };
  const settings = async (page: Page) => {
    await page.goto(`${options.updates}/settings/plugins/auto-update`, { waitUntil: "domcontentloaded" });
    await page.getByText("Rolled back", { exact: false }).first().waitFor({ timeout: 30_000 });
  };
  /** Scrolls to the update list and returns the area it covers. */
  const updateList = async (page: Page): Promise<Clip> => {
    await settings(page);
    const list = page.locator("ul", { hasText: "Rolled back" }).last();
    await list.evaluate((element) => element.scrollIntoView({ block: "end" }));
    await page.waitForTimeout(500);
    const top = (await page.getByRole("button", { name: "Check now" }).boundingBox())!;
    const box = (await list.boundingBox())!;
    return { x: box.x - 24, y: top.y - 52, width: box.width + 48, height: box.y + box.height - top.y + 76 };
  };

  try {
    for (const dir of ["screenshots", "docs"]) mkdirSync(join(options.root, dir), { recursive: true });
    {
      const page = await open();
      await settings(page);
      // Saved clicks must survive a reload.
      for (const on of [false, true]) {
        await page.getByLabel("Kanban").setChecked(on);
        await page.getByRole("button", { name: "Save" }).click();
        await page.getByText("Not saved yet").waitFor({ state: "detached" });
        await settings(page);
        await page.getByLabel("Kanban").waitFor();
        if ((await page.getByLabel("Kanban").isChecked()) !== on) throw new Error("a click in the picker was not saved");
      }
      await page.getByRole("heading", { name: "What to update" }).evaluate((element) => element.scrollIntoView({ block: "start" }));
      await shoot(page, "screenshots/settings.png");
    }
    {
      const page = await open();
      await page.goto(`${options.self}/automations`, { waitUntil: "domcontentloaded" });
      await page.getByText("Update the Auto Update plugin").first().waitFor({ timeout: 30_000 });
      await shoot(page, "screenshots/self-update.png");
    }
    const page = await open(2);
    const frame = await shoot(page, "docs/hero.png", await updateList(page));
    const icon = readFileSync(join(options.root, "assets", "icon.svg"), "utf8").replace('stroke="#000"', 'stroke="#f4f6fa"');
    const card = await (await browser.newContext({ viewport: { width: 1280, height: 640 }, offline: true })).newPage();
    await card.setContent(`<!doctype html><style>
      * { box-sizing: border-box; margin: 0 }
      body { width: 1280px; height: 640px; overflow: hidden; font-family: Inter, "Segoe UI", system-ui, sans-serif; background: linear-gradient(135deg, #1d2433, #2c3a52); color: #f4f6fa }
      header { height: 190px; padding: 30px 64px 0; display: flex; align-items: center; gap: 28px }
      svg { width: 84px; height: 84px } h1 { font-size: 56px; line-height: 1 } p { margin-top: 14px; font-size: 24px; color: #b8c2d6 }
      .frame { margin: 0 64px; height: 450px; overflow: hidden; border-radius: 12px 12px 0 0; background: #fff }
      img { display: block; width: 1100px; margin: 0 auto }
    </style><header>${icon}<div><h1>Auto Update</h1><p>Plugins, Codex and Claude Code update while bb is idle</p></div></header>
    <div class="frame"><img src="data:image/png;base64,${frame.toString("base64")}"></div>`);
    save("docs/social-preview.png", await card.screenshot());
  } finally {
    await browser.close();
  }
}
