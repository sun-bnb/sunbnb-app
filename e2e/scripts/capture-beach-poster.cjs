#!/usr/bin/env node
// Regenerates apps/user/app/beach-scene-poster.jpg — the still shown under the landing page's
// WebGL beach scene (apps/user/components/landing/beach-stage.tsx) until the scene has loaded.
//
//   cd e2e && node scripts/capture-beach-poster.cjs [url]      (default https://test.sunbnb.app/)
//
// The poster must be the SCENE ONLY. It was once a full-page screenshot with the hero card, the
// header icons and the cookie banner baked in; because the poster stays under the canvas while the
// scene fades in, that showed as a ghost copy of the "Your place under the sun" card on every load.
// So: everything but the canvas is hidden before the shot, and the page runs with reduced motion —
// that disables the camera's idle drift, giving the level opening frame the scene starts from.
// Needs a real GPU (headed Chromium): headless has no WebGL and would capture the old poster.
const path = require('node:path')
const { chromium } = require('@playwright/test')

;(async () => {
  const url = process.argv[2] || 'https://test.sunbnb.app/'
  const out = path.resolve(__dirname, '../../apps/user/app/beach-scene-poster.jpg')
  const browser = await chromium.launch({ headless: false, args: ['--enable-gpu', '--ignore-gpu-blocklist'] })
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    ignoreHTTPSErrors: true,
  })
  const page = await context.newPage()
  await page.goto(url, { waitUntil: 'load' })
  await page.waitForSelector('.lp-stage canvas', { timeout: 30_000 })
  await page.waitForTimeout(3000)
  await page.addStyleTag({
    content: 'body * { visibility: hidden !important; } .lp-stage, .lp-stage canvas { visibility: visible !important; }',
  })
  await page.waitForTimeout(800)
  await page.screenshot({ path: out, type: 'jpeg', quality: 82 })
  await browser.close()
  console.log(`wrote ${out}`)
})()
