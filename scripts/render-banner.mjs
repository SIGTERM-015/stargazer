#!/usr/bin/env node
/**
 * Render stargazer README banner and GitHub social preview PNGs from HTML sources.
 *
 * Usage:
 *   npx -y -p playwright-core@1.49 node scripts/render-banner.mjs
 */

import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { access } from "node:fs/promises";
import { createRequire } from "node:module";

async function loadPlaywrightCore() {
  try {
    return await import("playwright-core");
  } catch {
    const require = createRequire(import.meta.url);
    const searchDirs = [];

    if (process.env.NODE_PATH) {
      searchDirs.push(...process.env.NODE_PATH.split(delimiter).filter(Boolean));
    }
    if (process.env.PATH) {
      for (const entry of process.env.PATH.split(delimiter)) {
        if (entry.endsWith("node_modules/.bin")) {
          searchDirs.push(resolve(entry, ".."));
        }
      }
    }

    for (const dir of searchDirs) {
      try {
        const modPath = require.resolve("playwright-core", { paths: [dir] });
        return require(modPath);
      } catch {
        // try next search dir
      }
    }

    throw new Error(
      "Could not resolve 'playwright-core'. Run via:\n  npx -y -p playwright-core@1.49 node scripts/render-banner.mjs",
    );
  }
}

const { chromium } = await loadPlaywrightCore();

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  join(
    homedir(),
    ".cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell",
  );

const targets = [
  {
    name: "banner",
    html: join(repoRoot, "assets/banner.html"),
    output: join(repoRoot, "assets/banner.png"),
    width: 1280,
    height: 360,
    deviceScaleFactor: 2,
    omitBackground: true,
  },
  {
    name: "social-preview",
    html: join(repoRoot, "assets/social-preview.html"),
    output: join(repoRoot, "assets/social-preview.png"),
    width: 1280,
    height: 640,
    deviceScaleFactor: 1,
    omitBackground: false,
  },
];

async function main() {
  await access(executablePath);

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--font-render-hinting=none"],
  });

  try {
    for (const target of targets) {
      const context = await browser.newContext({
        viewport: { width: target.width, height: target.height },
        deviceScaleFactor: target.deviceScaleFactor,
      });
      const page = await context.newPage();

      await page.goto(pathToFileURL(target.html).href, {
        waitUntil: "networkidle",
      });

      // Wait for Google Fonts to finish loading and verify Cinzel + Inter are active
      const fontInfo = await page.evaluate(async () => {
        await document.fonts.ready;
        const loaded = [];
        for (const f of document.fonts) {
          if (f.status === "loaded") {
            loaded.push(`${f.family}:${f.weight}`);
          }
        }
        return Array.from(new Set(loaded));
      });

      // Small settle frame for crisp anti-aliased SVG/font painting
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      );

      await page.screenshot({
        path: target.output,
        type: "png",
        omitBackground: target.omitBackground,
        clip: { x: 0, y: 0, width: target.width, height: target.height },
      });

      console.log(
        `Rendered ${target.name}: ${target.output} (${target.width * target.deviceScaleFactor}x${target.height * target.deviceScaleFactor}) | fonts: ${fontInfo.join(", ")}`,
      );

      await context.close();
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
