import { readFile } from "node:fs/promises";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import jsQR from "jsqr";
import { PNG } from "pngjs";

type Mount = { name: string; url: string; full: boolean };
const mounts: Mount[] = JSON.parse(process.env.OPENQR_MOUNTS ?? "[]");

const TARGET = "https://example.com/openqr-static-acceptance";
const FG = "#8b0000";
const TILE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const SENTINEL = "OPENQR-NESTED-FIXTURE-ROOT-SENTINEL";

interface Log {
  paths: string[];
  bad: string[];
  external: string[];
  errors: string[];
}

/** Blocks every third-party request and records what the page did, per context. */
async function guard(context: BrowserContext, mount: Mount): Promise<Log> {
  const origin = new URL(mount.url).origin;
  const log: Log = { paths: [], bad: [], external: [], errors: [] };
  await context.route("**/*", (route) => {
    const u = route.request().url();
    if (u.startsWith(origin)) return route.continue();
    log.external.push(u);
    return route.abort("blockedbyclient");
  });
  context.on("request", (r) => {
    const u = new URL(r.url());
    if (u.origin === origin) log.paths.push(u.pathname);
  });
  context.on("response", (r) => {
    if (r.url().startsWith(origin) && r.status() >= 400) log.bad.push(`${r.status()} ${r.url()}`);
  });
  context.on("requestfailed", (r) => {
    if (r.url().startsWith(origin)) log.bad.push(`failed ${r.url()} ${r.failure()?.errorText}`);
  });
  context.on("page", (p) => watchPage(p, log));
  return log;
}

function watchPage(page: Page, log: Log) {
  page.on("pageerror", (e) => log.errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().includes("ERR_BLOCKED_BY_CLIENT")) log.errors.push(`console: ${m.text()}`);
  });
}

function assertClean(log: Log, mount: Mount, { allowExternal = false } = {}) {
  const base = new URL(mount.url).pathname;
  expect(log.errors, "page errors").toEqual([]);
  expect(log.bad, "failed same-origin responses").toEqual([]);
  expect(log.paths.filter((p) => !p.startsWith(base)), `requests outside ${base}`).toEqual([]);
  if (!allowExternal) expect(log.external, "third-party requests").toEqual([]);
}

async function openApp(browser: Browser, mount: Mount, url = mount.url) {
  const context = await browser.newContext({ acceptDownloads: true, colorScheme: "light" });
  const log = await guard(context, mount);
  const page = await context.newPage();
  await page.goto(url);
  await expect(page.getByText(SENTINEL)).toHaveCount(0);
  return { context, page, log };
}

const input = (page: Page) => page.getByRole("textbox", { name: "Content to encode" });

async function setForeground(page: Page, colour: string) {
  await page.getByRole("button", { name: "Customise design" }).click();
  await page.getByLabel("Foreground", { exact: true }).first().fill(colour);
  await page.getByRole("button", { name: "Done" }).click();
}

async function download(page: Page, format: "PNG" | "SVG" | "WebP" | "PDF") {
  await page.getByRole("combobox", { name: "Format" }).click();
  await page.getByRole("option", { name: format, exact: true }).click();
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download", exact: true }).click(),
  ]);
  return { name: dl.suggestedFilename(), bytes: await readFile((await dl.path())!) };
}

function decodePng(bytes: Buffer) {
  const png = PNG.sync.read(bytes);
  const qr = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  let dark: [number, number, number] = [255, 255, 255];
  for (let i = 0; i < png.data.length; i += 4) {
    const [r, g, b] = [png.data[i], png.data[i + 1], png.data[i + 2]];
    if (r + g + b < dark[0] + dark[1] + dark[2]) dark = [r, g, b];
  }
  return { text: qr?.data ?? null, dark, width: png.width };
}

/** Rasterises an exported image in the browser itself, then decodes it here. */
async function decodeViaBrowser(page: Page, bytes: Buffer, mime: string) {
  const px = await page.evaluate(
    async ({ b64, mime }) => {
      const img = new Image();
      img.src = `data:${mime};base64,${b64}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = c.height = 480;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, 480, 480);
      ctx.drawImage(img, 0, 0, 480, 480);
      return Array.from(ctx.getImageData(0, 0, 480, 480).data);
    },
    { b64: bytes.toString("base64"), mime }
  );
  return jsQR(new Uint8ClampedArray(px), 480, 480)?.data ?? null;
}

for (const mount of mounts) {
  test.describe(mount.name, () => {
    test("fresh load: interactive, branding, fonts, icons, all assets inside the mount, no third-party", async ({ browser }) => {
      const { context, page, log } = await openApp(browser, mount);
      await expect(input(page)).toBeEditable();
      await input(page).fill(TARGET);
      await expect(page.getByRole("button", { name: "Download", exact: true })).toBeEnabled();

      const light = page.locator('img[src$="openqr-logo-stacked.svg"]');
      const dark = page.locator('img[src$="openqr-logo-stacked-dark.svg"]');
      await expect(light).toBeVisible();
      await expect(light).toHaveAttribute("alt", /OpenQR/);
      await expect.poll(() => light.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);

      const fonts = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].filter((f) => f.status === "loaded").map((f) => `${f.family} ${f.weight}`);
      });
      expect(fonts.length, "loaded web fonts").toBeGreaterThan(0);
      expect(log.paths.some((p) => /\.(ttf|woff2?)$/.test(p)), "font request").toBe(true);

      // Headless Chromium may not fetch favicons itself: resolve and fetch each.
      const icons = await page.$$eval('link[rel~="icon"], link[rel="apple-touch-icon"]', (ls) =>
        ls.map((l) => (l as HTMLLinkElement).href)
      );
      expect(icons.length).toBeGreaterThanOrEqual(3);
      for (const href of icons) {
        expect(href.startsWith(mount.url), `${href} inside ${mount.url}`).toBe(true);
        const res = await page.request.get(href);
        expect(res.status(), href).toBe(200);
        expect(res.headers()["content-type"], href).toMatch(/image\//);
      }

      await page.getByRole("button", { name: "Toggle theme" }).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      await expect(dark).toBeVisible();
      await expect(light).toBeHidden();
      await expect.poll(() => dark.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);

      assertClean(log, mount);
      await context.close();
    });

    test("generate and export: PNG + SVG decode, WebP + PDF valid, styled", async ({ browser }) => {
      const { context, page, log } = await openApp(browser, mount);
      await input(page).fill(TARGET);
      await setForeground(page, FG);

      const png = await download(page, "PNG");
      expect(png.name).toMatch(/\.png$/);
      expect(png.bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
      const decoded = decodePng(png.bytes);
      expect(decoded.text).toBe(TARGET);
      expect(decoded.width).toBe(1024);
      // Darkest pixel is the chosen foreground, not the default ink: the style change reached the export.
      expect(decoded.dark.map((c) => Math.round(c / 8))).toEqual([0x8b, 0, 0].map((c) => Math.round(c / 8)));

      const svg = await download(page, "SVG");
      expect(svg.name).toMatch(/\.svg$/);
      const svgText = svg.bytes.toString("utf8");
      expect(svgText).toMatch(/^(<\?xml[^>]*>\s*)?<svg[\s>]/);
      expect(svgText.toLowerCase()).toContain(FG);
      expect(await decodeViaBrowser(page, svg.bytes, "image/svg+xml")).toBe(TARGET);

      const webp = await download(page, "WebP");
      expect(webp.name).toMatch(/\.webp$/);
      expect(webp.bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
      expect(webp.bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
      expect(await decodeViaBrowser(page, webp.bytes, "image/webp")).toBe(TARGET);

      const pdf = await download(page, "PDF");
      expect(pdf.name).toMatch(/\.pdf$/);
      expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      expect(pdf.bytes.subarray(-32).toString("latin1")).toContain("%%EOF");
      expect(pdf.bytes.length).toBeGreaterThan(1000);
      if (mount.full) {
        // The lazy PDF path: jsPDF + svg2pdf chunks fetched on demand from inside the mount.
        expect(log.paths.some((p) => /\/assets\/jspdf[^/]*\.js$/.test(p))).toBe(true);
        expect(log.paths.some((p) => /\/assets\/svg2pdf[^/]*\.js$/.test(p))).toBe(true);
      }

      assertClean(log, mount);
      await context.close();
    });

    test("share: real control, path kept, reopens in a fresh context with the design", async ({ browser }) => {
      const { context, page, log } = await openApp(browser, mount);
      const { origin, pathname } = new URL(mount.url);
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
      await input(page).fill(TARGET);
      await page.getByRole("button", { name: "Customise design" }).click();
      await page.getByLabel("Foreground", { exact: true }).first().fill(FG);
      await page.getByRole("button", { name: "Copy a link to this design" }).click();
      await expect(page.getByText("Link copied")).toBeVisible();
      const shared = await page.evaluate(() => navigator.clipboard.readText());
      const u = new URL(shared);
      expect(u.origin).toBe(origin);
      expect(u.pathname).toBe(pathname);
      expect(u.hash.length).toBeGreaterThan(20);
      assertClean(log, mount);
      await context.close();

      const fresh = await openApp(browser, mount, shared);
      await expect(input(fresh.page)).toHaveValue(TARGET);
      // Hash cleanup keeps the mount path, and that path still serves the generator.
      await expect.poll(() => fresh.page.url()).toBe(mount.url);
      await fresh.page.getByRole("button", { name: "Customise design" }).click();
      await expect(fresh.page.getByLabel("Foreground", { exact: true }).first()).toHaveValue(FG);
      await fresh.page.reload();
      await expect(input(fresh.page)).toBeEditable();
      await expect(fresh.page.getByText(SENTINEL)).toHaveCount(0);
      assertClean(fresh.log, mount);
      await fresh.context.close();
    });

    test("location picker (mocked map + geocoder), then language and theme", async ({ browser }) => {
      const { context, page, log } = await openApp(browser, mount);
      // Registered after the block-all route, so these win for the two hosts.
      await context.route(/^https:\/\/[a-d]\.basemaps\.cartocdn\.com\//, (r) =>
        r.fulfill({ status: 200, contentType: "image/png", body: TILE })
      );
      await context.route(/^https:\/\/nominatim\.openstreetmap\.org\/search/, (r) =>
        r.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "access-control-allow-origin": "*" },
          body: JSON.stringify([{ display_name: "Eiffel Tower, Paris", lat: "48.8584", lon: "2.2945" }]),
        })
      );

      await page.getByRole("button", { name: "Location", exact: true }).click();
      const search = page.getByRole("textbox", { name: "Search address" });
      await expect(search).toBeVisible();
      // Leaflet CSS arrived with the feature (tile pane z-index comes only from leaflet.css).
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.querySelector(".leaflet-tile-pane")!).zIndex))
        .toBe("200");
      if (mount.full) {
        expect(log.paths.some((p) => /\/assets\/location-picker[^/]*\.js$/.test(p))).toBe(true);
        expect(log.paths.some((p) => /\/assets\/location-picker[^/]*\.css$/.test(p))).toBe(true);
      }

      await search.fill("Eiffel");
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await page.getByRole("button", { name: "Eiffel Tower, Paris" }).click();
      await expect(page.getByText("48.8584, 2.2945")).toBeVisible();

      // Tap the map: the pin and the encoded coordinates move.
      const map = page.locator(".leaflet-container");
      const box = (await map.boundingBox())!;
      // Away from the zoom control (top-left) and attribution (bottom-right).
      await map.click({ position: { x: Math.round(box.width * 0.75), y: Math.round(box.height * 0.35) } });
      await expect(page.getByText("48.8584, 2.2945")).toHaveCount(0);
      const shown = await page.locator("span.font-mono").filter({ hasText: /^-?\d+(\.\d+)?, -?\d+(\.\d+)?$/ }).innerText();
      const [lat, lng] = shown.split(",").map((s) => Number(s.trim()));
      expect(Number.isFinite(lat) && Number.isFinite(lng)).toBe(true);
      const png = await download(page, "PNG");
      const geo = decodePng(png.bytes).text;
      expect(geo).toMatch(/^geo:/);
      expect(geo).toContain(String(lat));

      await page.getByRole("button", { name: "Switch language" }).click();
      await expect(page.locator("html")).toHaveAttribute("lang", "fr");
      await expect(page.getByRole("button", { name: "Personnaliser le design" })).toBeVisible();
      await page.getByRole("button", { name: "Changer de thème" }).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      await expect(page.locator('img[src$="openqr-logo-stacked-dark.svg"]')).toBeVisible();

      expect(log.external.filter((u) => !/cartocdn|nominatim/.test(u))).toEqual([]);
      assertClean(log, mount, { allowExternal: true });
      await context.close();
    });
  });
}
