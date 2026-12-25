import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const ci = process.argv.includes('--ci');
const linksOnly = process.argv.includes('--links-only');
const base = process.env.SITE_URL || 'http://127.0.0.1:63027/';
const evidence = process.env.EVIDENCE_DIR || 'work/verification';
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : chromium.executablePath()), args: ['--use-mock-keychain', '--password-store=basic'], headless: true });
// Hosted checks do not publish page PNGs. Locator screenshots still exercise visibility and scrolling.
async function capture(page, file, options) {
  if (!ci) await page.screenshot({ path: join(evidence, file), ...options });
}
const heldBack = ['B1'];
const results = [];
// The first-visit intro plays once per tab session; the page checks below start from the settled page.
const skipIntro = () => { try { sessionStorage.setItem('intro', '1'); } catch {} };
// Check rendered media, not social-preview metadata or unused files in assets.
async function portraitOnly(page) {
  assert.deepEqual(await page.locator('img').evaluateAll(imgs => imgs.filter(img =>
    !(img.matches('.mark > img, .intro-face > img') && /\/assets\/drawings\/portrait\.svg$/.test(new URL(img.currentSrc || img.src).pathname)) &&
    !(img.matches('.art > img') && /\/assets\/drawings\/(building|experience|values)\.svg$/.test(new URL(img.currentSrc || img.src).pathname))
  ).map(img => img.getAttribute('src'))), [], 'Only line drawings appear on the page; no profile photo');
  assert.equal(await page.locator('#about img, #about svg, #about figure, #about picture, #about video, #about canvas').count(), 0, 'About is text only');
  assert.equal(await page.locator('.bar img, .bar svg, .bar picture').count(), 0, 'Header bar has no avatar or portrait');
}
function recordPortrait(selector) {
  const samples = window.portraitSamples = [];
  const deadline = performance.now() + 10000;
  const tick = () => {
    const el = document.querySelector(selector);
    if (el?.querySelector('path')) {
      const sample = { p: parseFloat(getComputedStyle(el).getPropertyValue('--p')), scroll: scrollY,
        offsets: [...el.querySelectorAll('path')].map(path => parseFloat(getComputedStyle(path).strokeDashoffset.replace(/^calc\(/, ''))),
        face: parseFloat(getComputedStyle(el.querySelector('polygon')).opacity),
        running: el.getAnimations().some(a => a.playState === 'running') };
      if (!samples.length && sample.p > 0.08 && sample.p < 0.8) samples.push(sample);
      else if (samples.length && sample.p > samples[0].p + 0.1) { samples.push(sample); return; }
    }
    if (performance.now() < deadline) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
async function mastheadChecks(page, name, animated, js) {
  await portraitOnly(page);
  if (!js) {
    await page.waitForFunction(() => { const img = document.querySelector('.mark img'); return img?.complete && img.naturalWidth > 0; }, null, { timeout: 6000 });
    assert.equal(await page.locator('.mark img').evaluate(img => getComputedStyle(img).opacity), '1', 'No-JS portrait is visible');
  } else {
    await page.waitForFunction(() => document.querySelector('.mark svg path'), null, { timeout: 6000 });
    if (animated) {
      await page.waitForFunction(() => window.portraitSamples.length === 2, null, { timeout: 6000 });
      const [start, progressed] = await page.evaluate(() => window.portraitSamples);
      assert.ok(start.running && start.scroll === 0 && start.offsets.some(v => v < 1) && start.offsets.some(v => v > 0), `${name}: strokes draw on load without scrolling (${JSON.stringify(start)})`);
      assert.ok(progressed.p > start.p + 0.1 && progressed.scroll === 0, `${name}: strokes progress without scrolling`);
      // Every stroke draws at once (no face first, then hair and suit): all strokes are at the same stage.
      assert.ok(Math.max(...start.offsets) - Math.min(...start.offsets) < 0.001 && start.face > 0 && start.face < 1, `${name}: the whole portrait draws in together (${JSON.stringify({ ...start, offsets: [Math.min(...start.offsets), Math.max(...start.offsets)] })})`);
      await writeFile(join(evidence, `${name}-portrait-progress.json`), JSON.stringify([start, progressed], null, 2));
    } else {
      assert.ok(await page.locator('.mark').evaluate(m => !m.getAnimations().some(a => a.playState === 'running') &&
        [...m.querySelectorAll('path')].every(p => parseFloat(getComputedStyle(p).strokeDashoffset.replace(/^calc\(/, '')) === 0)), `${name}: reduced-motion portrait is fully drawn immediately`);
    }
    await page.waitForFunction(() => { const m = document.querySelector('.mark'); return !m.getAnimations().some(a => a.playState === 'running') &&
      [...m.querySelectorAll('path')].every(p => parseFloat(getComputedStyle(p).strokeDashoffset.replace(/^calc\(/, '')) === 0); }, null, { timeout: 6000 });
    assert.equal(await page.locator('.mark').evaluate(m => m.classList.contains('drawing')), animated, `${name}: reduced motion skips draw-in`);
    assert.equal(await page.evaluate(() => scrollY), 0, `${name}: portrait completes without scrolling`);
  }
  await capture(page, `${name}-portrait-3-finished.png`);
  results.push({ portrait: name, status: 'passed', mode: !js ? 'static SVG image' : animated ? 'strokes progress without scroll' : 'fully drawn, no animation' });
}
// First-visit intro: the line portrait (drawing itself in) and greeting alone, then on a scroll, key or swipe (or after about 3 seconds)
// they glide smoothly into the header picture and name while the page fades in. A reload or a deep link lands straight on the page.
async function introChecks(name, options, trigger) {
  const context = await browser.newContext(options);
  await context.addInitScript(recordPortrait, '.intro-face');
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // A blocked site.js must not leave the page hidden: the head script drops the intro after 4 seconds.
  if (trigger === 'blocked') await page.route('**/site.js*', route => route.abort());
  await page.goto(base, { waitUntil: trigger === 'none' || trigger === 'blocked' ? 'load' : 'domcontentloaded' });
  const state = () => page.evaluate(() => ({ on: document.documentElement.classList.contains('intro-on'), stage: !!document.querySelector('.intro-stage'),
    page: getComputedStyle(document.querySelector('.page')).opacity, h1: getComputedStyle(document.querySelector('.identity h1')).visibility,
    mark: getComputedStyle(document.querySelector('.mark img, .mark svg')).opacity }));
  if (trigger === 'blocked') await page.waitForTimeout(4500);
  if (trigger === 'none' || trigger === 'blocked') {
    assert.deepEqual(await state(), { on: false, stage: false, page: '1', h1: 'visible', mark: '1' }, `${name}: ${trigger === 'blocked' ? 'page and portrait show once a blocked site.js cancels the intro' : 'no intro without JavaScript'}`);
    await portraitOnly(page);
    assert.ok(await page.locator('.mark img').evaluate(img => img.complete && img.naturalWidth > 0 && /\/assets\/drawings\/portrait\.svg$/.test(new URL(img.src).pathname)), `${name}: loaded line portrait fallback`);
    await capture(page, `intro-${name}-fallback.png`);
    await context.close();
    results.push({ intro: name, status: 'passed', shown: false });
    return;
  }
  const still = options.reducedMotion === 'reduce';
  await page.waitForTimeout(1600);
  assert.deepEqual({ ...await state(), mark: undefined }, { on: true, stage: true, page: '0', h1: 'hidden', mark: undefined }, `${name}: only the intro shows on a first visit`);
  const hold = await page.evaluate(() => ({ hi: document.querySelector('.intro-hi').textContent, face: document.querySelectorAll('.intro-face svg path').length > 0,
    offsets: [...document.querySelectorAll('.intro-face svg path')].map(p => parseFloat(getComputedStyle(p).strokeDashoffset.replace(/^calc\(/, ''))),
    children: document.querySelector('.intro-stage').children.length,
    images: document.querySelectorAll('.intro-stage img').length,
    moving: document.querySelector('.intro-stage').getAnimations({ subtree: true }).filter(a => a.playState === 'running').length }));
  assert.ok(hold.hi === 'Hey, I’m Janus!' && hold.face, `${name}: line portrait and greeting`);
  assert.equal(hold.images, 0, `${name}: intro contains no photo images`);
  const offsets = still ? hold.offsets : await page.evaluate(() => window.portraitSamples[0]?.offsets || []);
  assert.ok(offsets.length && (still ? offsets.every(v => v === 0) : offsets.some(v => v > 0) && offsets.some(v => v < 1)), `${name}: intro portrait ${still ? 'fully drawn' : 'partly drawn'} (${offsets})`);
  assert.equal(hold.children, 2, `${name}: the intro is only the picture and greeting, no scroll cue`);
  if (still) assert.equal(hold.moving, 0, `${name}: reduced motion keeps the intro still`);
  // While the intro runs the page must not scroll or overflow sideways (a phone would zoom out).
  await page.evaluate(() => { window.introWatch = { wide: 0, scrolled: 0 }; const tick = () => { const w = window.introWatch;
    w.wide = Math.max(w.wide, document.documentElement.scrollWidth - innerWidth); w.scrolled = Math.max(w.scrolled, scrollY);
    if (document.documentElement.classList.contains('intro-on')) requestAnimationFrame(tick); }; tick(); });
  const { width, height } = options.viewport;
  if (trigger === 'wheel') { await page.mouse.move(width / 2, height / 2); await page.mouse.wheel(0, 600); }
  if (trigger === 'key') await page.keyboard.press('PageDown');
  if (trigger === 'touch') await (await context.newCDPSession(page)).send('Input.synthesizeScrollGesture', { x: width / 2, y: height * 0.7, yDistance: -300, gestureSourceType: 'touch' });
  const fired = await page.evaluate(() => performance.now());
  if (!still) {
    await page.waitForFunction(() => document.documentElement.classList.contains('intro-out'), null, { timeout: 4000 });
    await page.waitForTimeout(250);
    // The masthead portrait keeps drawing in, in step with the intro copy that lands on it; nothing else moves into place
    // (endless decorative loops such as the hotspot dots and the dozing cat are not entrances).
    const moving = await page.evaluate(() => [...document.querySelectorAll('.page *')].filter(el => !el.matches('.mark') && el.getAnimations().some(a => a.effect.getComputedTiming().iterations !== Infinity)).length);
    assert.equal(moving, 0, `${name}: the page fades in as a whole; no blocks are dealt into place`);
    await capture(page, `intro-${name}-2-mid.png`);
  }
  const ended = await (await page.waitForFunction(() => !document.documentElement.classList.contains('intro-on') && performance.now(), null, { timeout: 6000, polling: 'raf' })).jsonValue();
  if (trigger === 'auto') assert.ok(ended > 3000 && ended < 5000, `${name}: auto-advances after about 3 seconds (settled at ${Math.round(ended)} ms)`);
  else assert.ok(ended - fired < (still ? 600 : 2300), `${name}: the intro hands over in one short burst (${Math.round(ended - fired)} ms)`);
  await page.waitForTimeout(300);
  await capture(page, `intro-${name}-3-settled.png`);
  assert.deepEqual(await state(), { on: false, stage: false, page: '1', h1: 'visible', mark: '1' }, `${name}: the page is fully back`);
  const settled = await page.evaluate(() => ({ watch: window.introWatch, scrollY,
    moved: [...document.querySelectorAll('.contact, .jump, .label, .opening > *, .item, .art')].filter(el => getComputedStyle(el).transform !== 'none' && !el.matches('.reveal:not(.in)')).length,
    hidden: [...document.querySelectorAll('.reveal')].filter(el => el.getBoundingClientRect().top < innerHeight && getComputedStyle(el).opacity !== '1').length,
    mark: getComputedStyle(document.querySelector('.mark')).visibility }));
  await portraitOnly(page);
  assert.deepEqual(settled, { watch: { wide: 0, scrolled: 0 }, scrollY: 0, moved: 0, hidden: 0, mark: 'visible' }, `${name}: settled into the normal layout`);
  // The normal page works after the intro: the masthead portrait finishes drawn, the page scrolls and the bar takes over.
  await page.waitForFunction(() => { const m = document.querySelector('.mark'); return m.querySelector('svg') && (!m.classList.contains('drawing') || parseFloat(getComputedStyle(m).getPropertyValue('--p')) === 1); }, null, { timeout: 4000 });
  await page.mouse.move(width / 2, height / 2);
  await page.mouse.wheel(0, height * 0.6);
  await page.waitForTimeout(700);
  assert.ok(await page.evaluate(() => scrollY > 0), `${name}: the page scrolls after the intro`);
  await page.evaluate(() => scrollTo(0, 1600));
  await page.waitForTimeout(500);
  assert.ok(await page.locator('.bar').evaluate(el => el.classList.contains('on')), `${name}: header bar takes over after the intro`);
  // Repeat visit in the same tab, and a deep link in a new one, land straight on the page.
  await page.reload({ waitUntil: 'networkidle' });
  assert.equal((await state()).on, false, `${name}: no intro on a repeat visit`);
  const deep = await context.newPage();
  await deep.goto(new URL('#building', base).href, { waitUntil: 'networkidle' });
  assert.equal(await deep.evaluate(() => document.documentElement.classList.contains('intro-on')), false, `${name}: no intro on a deep link`);
  assert.deepEqual(errors, []);
  await context.close();
  results.push({ intro: name, status: 'passed', trigger, reorderMs: trigger === 'auto' ? null : Math.round(ended - fired), autoSettledMs: trigger === 'auto' ? Math.round(ended) : null });
}
// Pinned rails, scroll-scrubbed drawing and the condensed header bar.
// Easter eggs in the drawings (dist/eggs.js): drag, tap and hover parts of each drawing and the portrait.
// Points are in each drawing's own SVG units, mapped to the screen with the SVG's transform.
async function eggChecks(context, name, touch, animated) {
  await context.addInitScript(skipIntro);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const url = page.url.bind(page);
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('.mark .egg-hit') && document.querySelector('.span[data-art="building"] .egg-hit'), null, { timeout: 8000 });
  // Before a section drawing draws in, a faint copy of it shows, so its space never looks empty.
  const sketch = await page.evaluate(() => [...document.querySelectorAll('.art')].filter(f => f.querySelector('.egg-hit')).map(f => {
    const ink = f.querySelectorAll('svg > g > path:not(.ghost, .egg-fill), svg .egg > path:not(.ghost, .egg-new)').length, ghosts = [...f.querySelectorAll('.ghost')];
    return { ink, ghosts: ghosts.length, opacity: ghosts[0] && getComputedStyle(ghosts[0]).opacity };
  }));
  for (const s of sketch) assert.ok(animated ? s.ghosts === s.ink && s.opacity === '0.15' : s.ghosts === 0, `${name}: faint sketch under each drawing (${JSON.stringify(s)})`);
  if (animated && !touch) {
    const top = await page.evaluate(() => { const f = document.querySelector('.span[data-art="building"] .art'); return { p: parseFloat(getComputedStyle(f).getPropertyValue('--p')), visible: f.getBoundingClientRect().top < innerHeight }; });
    assert.ok(top.visible && top.p < 0.2, `${name}: Building drawing is on screen at the top, barely drawn (${JSON.stringify(top)})`);
    await capture(page, `eggs-${name}-sketch-at-top.png`);
  }
  const parts = () => page.evaluate(() => ['building', 'experience', 'values'].map(a => document.querySelectorAll(`.span[data-art="${a}"] .egg-hit`).length).concat(document.querySelectorAll('.mark .egg-hit').length));
  const cdp = touch ? await context.newCDPSession(page) : null;
  const at = (sel, x, y) => page.evaluate(([sel, x, y]) => { const m = document.querySelector(sel).getScreenCTM(); return [m.a * x + m.e, m.d * y + m.f]; }, [sel, x, y]);
  const tap = async (sel, x, y) => { const [sx, sy] = await at(sel, x, y); if (touch) await page.touchscreen.tap(sx, sy); else await page.mouse.click(sx, sy); await page.waitForTimeout(80); };
  const drag = async (sel, from, to, during) => {
    const [a, b] = await at(sel, ...from), [c, d] = await at(sel, ...to);
    if (touch) {
      const send = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
      await send('touchStart', a, b);
      for (let i = 1; i <= 8; i++) { await send('touchMove', a + (c - a) * i / 8, b + (d - b) * i / 8); await page.waitForTimeout(16); }
      await during?.(); await send('touchEnd');
    } else { await page.mouse.move(a, b); await page.mouse.down(); await page.mouse.move(c, d, { steps: 8 }); await during?.(); await page.mouse.up(); }
  };
  // Settle a section's drawing fully drawn and on screen.
  const show = async art => {
    await page.evaluate(art => { const s = document.querySelector(`.span[data-art="${art}"]`), f = s.querySelector('.art');
      scrollTo({ top: scrollY + (innerWidth > 760 ? s.getBoundingClientRect().top + s.offsetHeight - f.offsetHeight - 160 : f.getBoundingClientRect().top - 60), behavior: 'instant' }); }, art);
    await page.waitForFunction(art => document.querySelector(`.span[data-art="${art}"] .egg-hit`), art, { timeout: 8000 });
    await page.waitForTimeout(500);
  };
  const shot = async (file, sel) => page.locator(sel).screenshot({ path: join(evidence, `eggs-${name}-${file}.png`) });
  const chair = () => page.evaluate(() => getComputedStyle(document.querySelector('.span[data-art="building"] .egg-back').parentNode).transform);
  const B = '.span[data-art="building"] .art > svg', E = '.span[data-art="experience"] .art > svg', V = '.span[data-art="values"] .art > svg', M = '.mark > svg';

  await show('building');
  // A chair rolls with the pointer, holding the page still, and eases back on release (at once with reduced motion).
  const y0 = await page.evaluate(() => scrollY);
  let during;
  await drag(B, [250, 820], [330, 820], async () => { during = await chair(); await shot('building-chair-drag', B); });
  assert.ok(Math.abs(Number(during.split(', ')[4]) - 80) < 1.5, `${name}: chair follows the drag (${during})`);
  assert.equal(await page.evaluate(() => scrollY), y0, `${name}: dragging a chair does not scroll the page`);
  if (animated) assert.notEqual(await chair(), 'matrix(1, 0, 0, 1, 0, 0)', `${name}: chair eases back rather than jumping`);
  await page.waitForTimeout(900);
  assert.ok(['none', 'matrix(1, 0, 0, 1, 0, 0)'].includes(await chair()), `${name}: chair is back in place`);
  if (touch) {
    // A vertical swipe that starts on a draggable part still scrolls the page.
    const [a, b] = await at(B, 250, 820);
    const send = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: a, y }] });
    await send('touchStart', b); for (let i = 1; i <= 8; i++) { await send('touchMove', b - i * 25); await page.waitForTimeout(16); } await send('touchEnd');
    await page.waitForTimeout(300);
    assert.ok(await page.evaluate(() => scrollY) > y0 + 50, `${name}: a vertical swipe over a chair scrolls the page`);
    await show('building');
  }
  // Taps: a shelf drink lifts, the can fizzes, the chart regrows, the laptop sources tick off.
  await tap(B, 560, 150); await tap(B, 370, 700); await tap(B, 340, 515); await tap(B, 580, 590);
  if (animated) assert.ok(await page.evaluate(() => [...document.querySelectorAll('.span[data-art="building"] .egg')].some(g => g.getAnimations().length)), `${name}: tapped parts animate`);
  assert.ok(await page.evaluate(() => document.querySelectorAll('.span[data-art="building"] .egg-new:not(.egg-back)').length >= 6), `${name}: fizz and ticks appear`);
  await page.waitForTimeout(300);
  await shot('building-taps', B);
  // Secret: five taps on the idea card switch on a light bulb.
  for (let i = 0; i < 5; i++) await tap(B, 260, 220);
  await page.waitForTimeout(1600);
  assert.ok(await page.locator('.egg-bulb').count() === 1, `${name}: light bulb secret`);
  await shot('building-bulb', B);

  await show('experience');
  await drag(E, [140, 105], [400, 105]);
  await page.waitForTimeout(800);
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('.span[data-art="experience"] .egg')].some(g => { const [x, y] = (g.style.transform.match(/-?[\d.]+/g) || []).map(Number); return Math.abs(x - 260) < 1.5 && y === 0; })), `${name}: a cloud stays where it is dropped`);
  await tap(E, 320, 300); await tap(E, 170, 560); await tap(E, 320, 560); await tap(E, 320, 560); await tap(E, 600, 560); await tap(E, 460, 776);
  assert.ok(await page.evaluate(() => document.querySelectorAll('.span[data-art="experience"] .egg-dot').length) === 2, `${name}: Willis Tower lights blink`);
  await page.waitForTimeout(300);
  await shot('experience-taps', E);
  for (let i = 0; i < 5; i++) await tap(E, 572, 300);
  await page.waitForTimeout(2500);
  assert.ok(await page.locator('.egg-sky g').count() === 1, `${name}: plane secret`);
  await shot('experience-plane', E);

  await show('values');
  // A pawn moves anywhere on the board and stays there.
  await drag(V, [262, 425], [330, 470]);
  await page.waitForTimeout(800);
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('.span[data-art="values"] .egg')].some(g => { const [x, y] = (g.style.transform.match(/-?[\d.]+/g) || []).map(Number); return Math.abs(x - 68) < 1.5 && Math.abs(y - 45) < 1.5; })), `${name}: pawn stays where it is dropped`);
  await tap(V, 360, 445); await tap(V, 540, 130); await tap(V, 560, 545); await tap(V, 560, 670);
  await page.waitForTimeout(300);
  await shot('values-taps', V);
  for (let i = 0; i < 3; i++) await tap(V, 150, 720);
  for (let i = 0; i < 5; i++) await tap(V, 200, 200);
  await page.waitForTimeout(1300);
  assert.ok(await page.evaluate(() => document.querySelector('.egg-eaten') && [...document.querySelectorAll('.span[data-art="values"] .egg-new')].some(p => p.getAttribute('d').startsWith('M215 52'))), `${name}: sandwich and donation-box secrets`);
  await shot('values-secrets', V);

  // Portrait: a tap blinks, the tie swings, the pocket square peeks out, and the seventh face tap adds a flower.
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await page.waitForTimeout(500);
  // Sample the 140ms blink in the input event, before the touch driver returns.
  await page.evaluate(() => {
    const lids = document.querySelector('.egg-lids');
    addEventListener('pointerup', () => {
      const before = lids.getAnimations();
      addEventListener('pointerup', () => {
        window.tappedBlink = lids.getAnimations().filter(animation => !before.includes(animation)).length;
      }, { once: true });
    }, { capture: true, once: true });
  });
  await tap(M, 600, 520);
  assert.ok(await page.evaluate(() => window.tappedBlink === 1), `${name}: blink`);
  await shot('portrait-blink', '.mark');
  await page.waitForTimeout(300);
  await tap(M, 600, 1000);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.egg-copy')).display), animated ? 'inline' : 'none', `${name}: tie swings (still with reduced motion)`);
  await page.waitForTimeout(1600);
  await tap(M, 850, 1110);
  for (let i = 0; i < 6; i++) { await tap(M, 600, 520); await page.waitForTimeout(150); }
  await page.waitForTimeout(900);
  assert.ok(await page.locator('.egg-flower').count() === 1 && await page.locator('.egg-square').count() === 1, `${name}: flower secret and pocket square`);
  await shot('portrait-flower', '.mark');
  assert.deepEqual(await parts(), [24, 10, 15, 4], `${name}: interactive parts in Building, Experience, Values and the portrait`);
  // Nothing in a drawing navigates or throws.
  assert.equal(url(), base, `${name}: playing with the drawings never navigates`);
  assert.deepEqual(errors, [], `${name}: no page errors`);
  results.push({ eggs: name, status: 'passed' });
}
async function railChecks(context, name, pinned, animated) {
  await context.addInitScript(skipIntro);
  const page = await context.newPage();
  await page.goto(base, { waitUntil: 'networkidle' });
  // Jump instantly so every measurement is taken at rest, not mid smooth-scroll.
  await page.evaluate(() => { document.documentElement.style.scrollBehavior = 'auto'; });
  const bar = page.locator('.bar');
  assert.equal(await bar.evaluate(el => el.classList.contains('on')), false, 'Bar hidden while the header shows');
  await capture(page, `rails-${name}-bar-hidden.png`);
  const span = page.locator('.span[data-art="experience"]');
  const fig = span.locator('.art');
  await span.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('.span[data-art="experience"] .art svg'));
  const at = async t => {
    await page.evaluate(t => { const s = document.querySelector('.span[data-art="experience"]'); const f = s.querySelector('.art');
      const pin = parseFloat(getComputedStyle(f).top) || 0; scrollTo(0, scrollY + s.getBoundingClientRect().top - pin + t * (s.offsetHeight - f.offsetHeight)); }, t);
    await page.waitForTimeout(250);
    await capture(page, `rails-${name}-pin-${t}.png`);
    return page.evaluate(() => { const f = document.querySelector('.span[data-art="experience"] .art'); const l = document.querySelector('#experience-label');
      return { top: f.getBoundingClientRect().top, label: l.getBoundingClientRect().top, pin: parseFloat(getComputedStyle(f).top), position: getComputedStyle(f).position,
        p: f.classList.contains('drawing') ? parseFloat(getComputedStyle(f).getPropertyValue('--p')) : 1, drawing: f.classList.contains('drawing'), bar: document.querySelector('.bar').classList.contains('on'),
        barBottom: document.querySelector('.bar').getBoundingClientRect().bottom, current: document.querySelector('.bar [aria-current]')?.textContent }; });
  };
  const a = await at(0.1), b = await at(0.6), c = await at(1.4);
  assert.ok(a.bar && a.current === 'Experience', `${name}: bar shows and marks Experience (${JSON.stringify(a)})`);
  if (!pinned) {
    assert.equal(a.position, 'static', 'Phone: no pinned rails');
  } else {
    assert.ok(Math.abs(a.top - a.pin) < 2 && Math.abs(b.top - b.pin) < 2, `${name}: drawing pinned while entries scroll`);
    assert.ok(Math.abs(a.label - a.pin) < 2 && Math.abs(b.label - b.pin) < 2, `${name}: section label pinned`);
    assert.ok(a.pin >= a.barBottom, `${name}: rails sit below the bar`);
    assert.ok(c.top < c.pin - 40, `${name}: drawing releases at the end of its span`);
    if (!animated) assert.ok(!a.drawing, `${name}: reduced motion shows drawings fully drawn`);
  }
  if (animated) {
    // Draw-in happens while the section is on screen: it starts as the section (phones: the drawing) enters,
    // is partly drawn with entries readable beside it, and is complete while the section's text is still visible.
    const place = frac => page.evaluate(([frac, wide]) => {
      const s = document.querySelector('.span[data-art="experience"]'), f = s.querySelector('.art');
      const el = wide ? s : f; scrollTo(0, scrollY + el.getBoundingClientRect().top - frac * innerHeight);
    }, [frac, pinned]);
    const read = () => page.evaluate(() => {
      const s = document.querySelector('.span[data-art="experience"]'), f = s.querySelector('.art');
      const visibleText = [...s.querySelectorAll('.entries p')].filter(el => { const r = el.getBoundingClientRect(); return r.bottom > 60 && r.top < innerHeight; }).length;
      return { p: parseFloat(getComputedStyle(f).getPropertyValue('--p')), visibleText, artTop: f.getBoundingClientRect().top, artBottom: f.getBoundingClientRect().bottom };
    });
    const samples = [];
    for (const frac of [0.9, 0.75, 0.5, 0.3, 0.1]) {
      await place(frac); await page.waitForTimeout(200); samples.push(await read());
      await capture(page, `rails-${name}-draw-${frac}.png`);
    }
    if (pinned) for (let k = 1; k <= 12; k++) { await page.evaluate(() => scrollBy(0, innerHeight * 0.15)); await page.waitForTimeout(120); const r = await read(); samples.push(r); if (r.p >= 1) break; }
    const ps = samples.map(x => x.p);
    assert.equal(ps[0], 0, `${name}: nothing drawn before the section enters (${ps})`);
    assert.ok(ps[1] > 0 && ps[1] < 0.5, `${name}: drawing starts as soon as the section enters (${ps})`);
    assert.ok(ps.every((v, i) => i === 0 || v >= ps[i - 1]), `${name}: drawing progress follows the scroll (${ps})`);
    const partial = samples.filter(x => x.p > 0.05 && x.p < 0.95);
    assert.ok(partial.length >= 2 && partial.every(x => x.visibleText > 0 && x.artBottom > 0), `${name}: text is on screen beside a partly drawn image (${JSON.stringify(partial)})`);
    const done = samples.find(x => x.p >= 1);
    assert.ok(done && done.visibleText > 0 && done.artBottom > 0, `${name}: drawing completes while the section is still on screen (${JSON.stringify(samples.at(-1))})`);
  }
  if (pinned) {
    // Every section: a pinned drawing always has its section's text beside it, and it is complete before it releases.
    for (const slug of await page.locator('.span').evaluateAll(spans => spans.map(sp => sp.dataset.art))) {
      const sel = `.span[data-art="${slug}"]`;
      await page.evaluate(sel => { const sp = document.querySelector(sel); scrollTo(0, scrollY + sp.getBoundingClientRect().top - 0.9 * innerHeight); }, sel);
      let wasPinned = false, released = null;
      for (let k = 0; k < 80 && !released; k++) {
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        const r = await page.evaluate(sel => {
          const sp = document.querySelector(sel), f = sp.querySelector('.art'), pin = parseFloat(getComputedStyle(f).top);
          const blocks = [...sp.querySelectorAll('.entries > *')].filter(el => el.getClientRects().length), last = blocks[blocks.length - 1].getBoundingClientRect();
          const top = f.getBoundingClientRect().top;
          return { pinned: Math.abs(top - pin) < 1.5 && sp.getBoundingClientRect().top < pin - 1, gone: top < pin - 1.5, lastBottom: last.bottom, pin,
            p: f.classList.contains('drawing') ? parseFloat(getComputedStyle(f).getPropertyValue('--p')) : 1 };
        }, sel);
        if (r.pinned) { wasPinned = true; assert.ok(r.lastBottom > r.pin + 40, `${name}/${slug}: pinned drawing has its section's text beside it (${JSON.stringify(r)})`); }
        if (r.gone) released = r;
        // The last section can reach the page end before its drawing scrolls away; that counts as its end.
        const moved = await page.evaluate(() => { const y = scrollY; scrollBy(0, innerHeight * 0.08); return scrollY !== y; });
        if (!moved && !released) released = r;
      }
      assert.ok(released, `${name}/${slug}: drawing releases or the page ends`);
      assert.equal(released.p, 1, `${name}/${slug}: drawing is complete before it releases`);
    }
  }
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(500);
  assert.equal(await bar.evaluate(el => el.classList.contains('on')), false, `${name}: bar expands back into the header at the top`);
  await capture(page, `rails-${name}-bar-return.png`);
  await page.close();
  results.push({ rails: name, status: 'passed' });
}
const noOverflow = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const scenarios = [
    { name: 'desktop', viewport: { width: 1440, height: 1000 } },
    { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
    { name: 'compact', viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true },
    { name: 'reduced', viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' },
    { name: 'no-js', viewport: { width: 390, height: 844 }, javaScriptEnabled: false },
];

async function bookChecks(page, name, animated, books) {
  if (animated) await page.evaluate(() => {
    window.bookSpins = new Set();
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      const pop = this.closest?.('.book-pop');
      if (pop && this.classList.contains('cover') && /rotateY\(90deg\)/.test(JSON.stringify(keyframes))) window.bookSpins.add(pop.id);
      return animate.call(this, keyframes, options);
    };
  });
  for (const [i, id] of books) {
    const spine = page.locator(`[popovertarget="book-${id}"].spine`);
    await spine.click();
    const pop = page.locator(`#book-${id}`);
    assert.ok(await pop.evaluate(el => el.matches(':popover-open')), `${id}: spine opens its book`);
    const motionState = await pop.evaluate(el => ({ ink: el.querySelector('.cover-art path') && getComputedStyle(el.querySelector('.cover-art path')).animationName, paths: el.querySelectorAll('.cover-art path').length }));
    assert.ok(motionState.paths >= 1, `${id}: cover has its own line illustration`);
    const spins = () => page.evaluate(id => document.querySelector(`#book-${id} .cover`).getAnimations().some(a => /rotateY\(90deg\)/.test(JSON.stringify(a.effect.getKeyframes()))), id);
    if (animated) await page.waitForFunction(id => window.bookSpins.has(`book-${id}`), id, { timeout: 1000 })
      .catch(() => { throw new Error(`${id}: book never spun into the preview`); });
    else { await page.waitForTimeout(100); assert.equal(await spins(), false, `${id}: no spin without motion`); }
    assert.equal(motionState.ink, animated || name === 'no-js' ? 'cover-ink' : 'none', `${id}: illustration draws in only with motion`);
    // A JS-disabled document animates CSS but never calls the frame-based poll.
    if (name === 'no-js') await page.waitForTimeout(2000);
    else await page.waitForFunction(id => [...document.querySelectorAll(`#book-${id} .cover-art path`)]
      .every(path => parseFloat(getComputedStyle(path).strokeDashoffset || 0) === 0), id,
    { timeout: name === 'reduced' ? 300 : 2000 });
    assert.ok(await pop.locator('.cover').isVisible() && (await pop.locator('.cover-title').textContent()) === (await spine.textContent()), `${id}: cover drawing shows the title`);
    assert.ok(await pop.evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; }), `${id}: book fits the screen`);
    assert.ok(await pop.locator('.cover-art path').evaluateAll(ps => ps.every(p => parseFloat(getComputedStyle(p).strokeDashoffset || 0) === 0)), `${id}: illustration finishes drawn`);
    if (name !== 'no-js') {
      await pop.locator('.cover-art').click();
      assert.ok(await pop.locator('.cover-art').evaluate(el => el.classList.contains('on') && el.querySelector('.e')), `${id}: cover has a part that plays on click`);
    }
    await capture(page, `${name}-book-${id}.png`);
    if (i % 2) await page.keyboard.press('Escape'); else await pop.locator('.book-close').click();
    assert.equal(await pop.evaluate(el => el.matches(':popover-open')), false, `${id}: book closes`);
    // Sample the 520ms return flight each frame through the existing 700ms deadline.
    if (animated) await page.waitForFunction(id => {
      const button = document.querySelector(`.spine[popovertarget="book-${id}"]`);
      return button.checkVisibility({ visibilityProperty: true }) && button.getBoundingClientRect().width > 0 &&
        button.getBoundingClientRect().height > 0;
    }, id, { timeout: 700 });
    assert.equal(await spine.evaluate(el => getComputedStyle(el).visibility), 'visible', `${id}: book returns to the shelf`);
  }
}

async function resumeCheck(page) {
  const resume = await page.request.get(new URL('assets/janus-tsen-resume.pdf', base).href);
  assert.ok(resume.ok() && resume.headers()['content-type'] === 'application/pdf', 'Resume PDF is served');
}

async function redirectChecks(page) {
  // Old page URLs land on their home sections.
  for (const [path, id] of [['building', 'building'], ['experience', 'experience'], ['about', 'about'], ['bookshelf', 'books']]) {
    await page.goto(new URL(`${path}/`, base).href);
    await page.waitForURL(`${base}#${id}`);
  }
}

async function homeChecks(scenario) {
    const { name, ...options } = scenario;
    const animated = name !== 'reduced' && name !== 'no-js';
    const context = await browser.newContext(options);
    await context.addInitScript(skipIntro);
    if (animated) await context.addInitScript(recordPortrait, '.mark');
    const page = await context.newPage();
    const errors = [];
    const watchErrors = tab => {
      tab.on('pageerror', error => errors.push(error.message));
      tab.on('response', response => { if (response.url().startsWith(base) && response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
    };
    watchErrors(page);
    assert.equal((await page.goto(base, { waitUntil: 'networkidle' })).status(), 200);
    await page.evaluate(() => document.fonts.ready);
    if (linksOnly) {
      await resumeCheck(page);
      await redirectChecks(page);
      assert.deepEqual(errors, []);
      await context.close();
      results.push({ links: name, status: 'passed' });
      return;
    }
    await mastheadChecks(page, name, animated, name !== 'no-js');
    assert.equal(await page.locator('h1').textContent(), 'Janus Tsen');
    assert.ok(await page.evaluate(() => document.fonts.check('17px "Hedvig Letters Serif"') && document.fonts.check('italic 17px "Crimson Pro"') && document.fonts.check('28px "Unica One"')), 'Site fonts load');
    assert.equal(await page.getByRole('link', { name: 'GitHub', exact: true }).first().getAttribute('href'), 'https://github.com/janustsen');
    assert.equal(await page.getByRole('link', { name: 'Email', exact: true }).first().getAttribute('href'), 'mailto:janustsen@outlook.com');
    assert.deepEqual(await page.locator('main > section').evaluateAll(secs => secs.map(sec => sec.id)), ['about', 'building', 'experience', 'values', 'books', 'interests'], 'Sections in order; Strategy, Tech & AI and Design are gone');
    for (const id of ['about', 'building', 'experience', 'values', 'books', 'interests']) assert.equal(await page.locator(`#${id} h2.label`).count(), 1, `${id} has a section label`);
    assert.equal(await page.locator('a[href="#strategy"], a[href="#ai"], a[href="#design"]').count(), 0, 'No links to removed sections');
    // Resume sits in the contact row (and the bar and footer rows) and serves a PDF.
    assert.deepEqual(await page.locator('.contact a').allTextContents(), ['Email', 'LinkedIn', 'GitHub', 'X', 'Resume']);
    for (const row of ['.contact', '.bar-social', '.footer-links']) assert.equal(await page.locator(`${row} a`, { hasText: 'Resume' }).getAttribute('href'), '/assets/janus-tsen-resume.pdf', `${row} links the resume`);
    await resumeCheck(page);
    // About runs the full width of the content column.
    assert.ok(await page.locator('#about').evaluate(s => Math.abs(s.querySelector('.opening').getBoundingClientRect().right - s.querySelector('.items').getBoundingClientRect().right) < 2), 'About spans the page');
    assert.ok(await noOverflow(page), `${name}: no horizontal overflow at load`);
    await capture(page, `${name}-home-top.png`);

    // Held-back personal entries stay hidden; nothing on the page carries a draft tag.
    assert.deepEqual(await page.locator('[data-draft]').evaluateAll(els => els.map(el => el.dataset.draft)), heldBack);
    for (const id of heldBack) assert.equal(await page.locator(`[data-draft="${id}"]`).isVisible(), false, `${id} is held back`);
    assert.equal(await page.locator('main *').evaluateAll(els => els.filter(el => /Draft|for approval/i.test(getComputedStyle(el, '::before').content)).length), 0, 'No draft tags shown');

    // Scroll reveal: below-the-fold content waits for the viewport only when motion is welcome.
    const late = page.locator('main > section').last().locator('.reveal').last();
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('js')), animated);
    assert.equal(await late.evaluate(el => getComputedStyle(el).opacity), animated ? '0' : '1');
    assert.equal(await page.locator('.opening').evaluate(el => getComputedStyle(el).opacity), '1', 'Opening About text is visible at once');
    assert.equal(await page.locator('#about').evaluate(el => el === document.querySelector('main > section')), true, 'About opens the page');
    assert.equal(await page.locator('.reveal').evaluateAll(els => els.filter(el => el.getBoundingClientRect().top < innerHeight && getComputedStyle(el).opacity !== '1').length), 0, 'Content on screen at load shows at once');
    for (let y = 0; y < await page.evaluate(() => document.documentElement.scrollHeight); y += 500) {
      await page.evaluate(top => scrollTo(0, top), y);
      await page.waitForTimeout(40);
    }
    if (name === 'no-js') await page.waitForTimeout(100);
    else await page.waitForFunction(() => [...document.querySelectorAll('.reveal')].every(el => el.closest('[hidden]') || getComputedStyle(el).opacity === '1'), null, { timeout: 2500 });
    assert.equal(await page.locator('.reveal').evaluateAll(els => els.filter(el => !el.closest('[hidden]') && getComputedStyle(el).opacity !== '1').length), 0, 'Everything is visible after scrolling');
    // Masthead mark: the line portrait (no photo anywhere), drawn in once on load with motion, whole without it.
    await portraitOnly(page);
    if (name !== 'no-js') {
      await page.waitForFunction(() => document.querySelector('.mark svg'), null, { timeout: 6000 })
        .catch(() => { throw new Error(`${name}: masthead portrait was never inlined (portrait.svg fetch or site.js failed)`); });
      await page.waitForFunction(() => !document.querySelector('.mark').getAnimations().some(a => a.playState === 'running'), null, { timeout: 6000 })
        .catch(() => { throw new Error(`${name}: masthead portrait draw-in never finished`); });
    }
    const mark = await page.locator('.mark').evaluate((m, js) => {
      if (!js) { const img = m.querySelector('img'); return { svg: false, src: /\/assets\/drawings\/portrait\.svg\?v=\w+$/.test(img.src) && img.complete && img.naturalWidth > 0, alt: img.alt }; }
      return { svg: m.querySelectorAll('svg path').length > 0, src: true, alt: m.querySelector('svg').getAttribute('aria-label'), drawing: m.classList.contains('drawing'),
        p: m.classList.contains('drawing') ? parseFloat(getComputedStyle(m).getPropertyValue('--p')) : 1 };
    }, name !== 'no-js');
    assert.ok(mark.src && mark.alt === 'Line drawing of Janus Tsen' && (name === 'no-js' || (mark.svg && mark.p === 1 && mark.drawing === animated)), `Masthead mark is the line portrait, drawn in ${animated ? 'on load' : 'whole'} (${JSON.stringify(mark)})`);
    // Every span's drawing is on the page: inline SVG strokes with JavaScript, the image file without it.
    await page.waitForFunction(js => [...document.querySelectorAll('.art')].every(fig => js ? fig.querySelectorAll('svg path').length > 0 : fig.querySelector('img').complete && fig.querySelector('img').naturalWidth > 0), name !== 'no-js');
    assert.deepEqual(await page.locator('main > section').evaluateAll(secs => secs.map(sec => sec.querySelectorAll('.art').length)), [0, 1, 1, 1, 0, 0], 'One drawing each for Building, Experience and Values; none beside About, Books or Other interests');
    await page.waitForFunction(() => { const path = [...document.querySelectorAll('.art')].pop().querySelector('svg path:last-of-type');
      return !path || parseFloat(getComputedStyle(path).strokeDashoffset) === 0; }, null, { timeout: 6000 });
    assert.equal(await page.locator('a').evaluateAll(links => links.filter(a => /[\u2197\u2196\u2198\u2199]/.test(a.textContent)).length), 0, 'Links carry no arrow glyphs');
    await capture(page, `${name}-home-full.png`, { fullPage: true });

    // Section jumps and project disclosures.
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForFunction(() => scrollY === 0, null, { timeout: 6000 });
    await page.waitForTimeout(100);
    if (name !== 'no-js') assert.ok(await page.locator('.mark').evaluate(m =>
      !m.getAnimations().some(a => a.playState === 'running') && [...m.querySelectorAll('path')].every(p => parseFloat(getComputedStyle(p).strokeDashoffset.replace(/^calc\(/, '')) === 0)), `${name}: scrolling back does not replay the portrait`);
    await page.locator('.jump').getByRole('link', { name: 'Experience' }).click();
    await page.waitForURL(`${base}#experience`);
    for (let attempt = 0; attempt < 50 && Math.abs(await page.locator('#experience').evaluate(el => el.getBoundingClientRect().top)) >= 4; attempt++) await page.waitForTimeout(100);
    assert.ok(await page.locator('#experience').evaluate(el => Math.abs(el.getBoundingClientRect().top - parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)) < 4), 'Jump link lands on its section, below the bar');
    for (const id of ['cadelen', 'trus']) {
      const summary = page.locator(`#${id} summary`);
      await summary.click();
      assert.equal(await page.locator(`#${id} details`).getAttribute('open'), '');
      assert.equal(await page.locator(`#${id} .detail-body`).evaluate(el => getComputedStyle(el).animationName), name === 'reduced' ? 'none' : 'note-open');
      await capture(page, `${name}-${id}-open.png`);
      await summary.press('Enter');
      assert.equal(await page.locator(`#${id} details`).getAttribute('open'), null);
    }
    await page.keyboard.press('Tab');
    assert.ok(await page.evaluate(() => ['A', 'SUMMARY'].includes(document.activeElement.tagName)));

    // Books: spines on a drawn shelf (the held-back one hidden); a spine opens a native popover with a line-drawn cover and its note.
    assert.equal(await page.locator('.spine:visible').count(), 28, 'Eight read books and the 20 suggested reads are on the shelf');
    assert.equal(await page.locator('#books img, #books .art').count(), 0, 'Books has no side drawing');
    await page.evaluate(() => document.getElementById('books').scrollIntoView({ behavior: 'instant' }));
    if (name !== 'no-js') await page.waitForFunction(() => [...document.querySelectorAll('#books .reveal')].every(el => getComputedStyle(el).opacity === '1'), null, { timeout: 2000 });
    await capture(page, `${name}-books-shelf.png`);
    // A lived-in shelf: books leaning on a neighbour, two flat stacks, a bookend and drawn props.
    const shelves = await page.locator('.shelf-row').evaluateAll(rows => rows.map(row => ({ stack: row.querySelectorAll('.stack .spine.flat').length, lean: row.querySelectorAll('.spine.lean, .spine.lean-right').length, face: row.querySelectorAll('.spine.face').length })));
    assert.ok(shelves.length === 3 && shelves.every(s => s.stack >= 2 && s.stack <= 4 && s.lean >= 1 && s.face >= 1) && await page.locator('.bookend').count() === 1, `Every shelf has a flat stack, a leaning book and a face-out book (${JSON.stringify(shelves)})`);
    // Every book: the spine opens its popover; with motion the cover spins out of the shelf (rotateY) into place and its own
    // line illustration draws in; reduced motion fades. Each cover has a click-to-play part; Escape or Close closes it.
    const ids = await page.locator('.spine:visible').evaluateAll(els => els.map(el => el.getAttribute('popovertarget').slice(5)));
    assert.equal(ids.length, 28);
    const books = [...ids.entries()];
    // Split the 28 books across parallel tabs: 3 tabs for no-js (each popover waits 2s for CSS cover-ink),
    // 2 tabs for scripted scenarios (each tab owns its own popover and keyboard focus).
    const tabCount = name === 'no-js' ? 3 : 2;
    const chunk = Math.ceil(books.length / tabCount);
    const extraContexts = [];
    const bookTabs = [page];
    for (let t = 1; t < tabCount; t++) {
      const shelfContext = await browser.newContext(options);
      await shelfContext.addInitScript(skipIntro);
      const tab = await shelfContext.newPage();
      watchErrors(tab);
      await tab.goto(base, { waitUntil: 'networkidle' });
      await tab.evaluate(() => document.fonts.ready);
      await tab.evaluate(() => document.getElementById('books').scrollIntoView({ behavior: 'instant' }));
      if (name !== 'no-js') {
        await tab.waitForFunction(() => [...document.querySelectorAll('#books .reveal')].every(el => getComputedStyle(el).opacity === '1'), null, { timeout: 2500 });
      }
      extraContexts.push(shelfContext);
      bookTabs.push(tab);
    }
    try {
      await Promise.all(bookTabs.map((tab, t) => bookChecks(tab, name, animated, books.slice(t * chunk, (t + 1) * chunk))));
    } finally {
      await Promise.all(extraContexts.map(ctx => ctx.close()));
    }
    if (name !== 'no-js') {
      // Shelf easter eggs: dragging a leaning book upright never opens it and it eases back; the mug steams, the glasses flip, the bookend reveals a mouse after five nudges, the spider drops on its thread.
      const lean = page.locator('.spine.lean').first();
      await lean.scrollIntoViewIfNeeded();
      const b = await lean.boundingBox();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2 + 30, b.y + b.height / 2, { steps: 5 });
      assert.ok(Math.abs(parseFloat(await lean.evaluate(el => getComputedStyle(el).rotate))) < 4, 'Leaning book drags upright');
      await page.mouse.up();
      assert.equal(await page.evaluate(() => !!document.querySelector('.book-pop:popover-open')), false, 'Dragging a book does not open it');
      await page.waitForTimeout(1000);
      assert.equal(await lean.evaluate(el => getComputedStyle(el).rotate), '-9deg', 'Leaning book eases back');
      for (let n = 0; n < 5; n++) await page.locator('.bookend').click();
      await page.locator('.mug').click(); await page.locator('.glasses').click(); await page.locator('.open-book').click();
      assert.ok(await page.evaluate(() => document.querySelector('.mug.on') && document.querySelector('.glasses.on') && document.querySelector('.bookend.found') && document.querySelector('.open-book.on')), 'Shelf props respond');
      await page.locator('.spider').scrollIntoViewIfNeeded();
      await page.evaluate(() => scrollBy(0, -120));
      const sp = await page.locator('.spider svg').boundingBox();
      await page.mouse.move(sp.x + 10, sp.y + 8); await page.mouse.down(); await page.mouse.move(sp.x + 10, sp.y + 80, { steps: 5 });
      assert.ok(parseFloat(await page.locator('.spider').evaluate(el => getComputedStyle(el).getPropertyValue('--drop'))) > 60, 'Spider drops on its thread');
      await page.mouse.up();
      await page.waitForTimeout(1100);
      await page.locator('.bookcase').screenshot({ path: join(evidence, `${name}-books-shelf-played.png`) });
    }

    // Other interests: a drawn scene; every object is a real button that opens its hobby card (one at a time, Escape or a click outside closes it).
    const hobbies = { climbing: 'Climbing', karate: 'Karate', 'board-game': 'Board game design', sewing: 'Sewing', running: 'Running', hair: 'Cutting hair', fashion: 'Fashion', thrifting: 'Thrifting' };
    assert.equal(await page.locator('#interests .hobby').count(), 8, 'Eight hobby objects in the scene');
    assert.equal(await page.locator('#interests article, #interests .entries').count(), 0, 'Hobbies are no longer a left-aligned list');
    await page.evaluate(() => document.getElementById('interests').scrollIntoView({ behavior: 'instant' }));
    if (name !== 'no-js') {
      await page.waitForFunction(expectShimmer =>
        [...document.querySelectorAll('#interests .reveal')].every(el => getComputedStyle(el).opacity === '1') &&
        (!expectShimmer || document.querySelector('.scene').classList.contains('shimmer')),
      animated, { timeout: 2500 });
    }
    await page.locator('#interests').screenshot({ path: join(evidence, `${name}-hobbies-scene.png`) });
    const sceneBox = await page.locator('.scene').boundingBox(), itemsBox = await page.locator('#interests .items').boundingBox();
    assert.ok(Math.abs((sceneBox.x - itemsBox.x) - (itemsBox.x + itemsBox.width - sceneBox.x - sceneBox.width)) < 2, `${name}: hobbies scene is centered`);
    let previous = null;
    for (const [id, title] of Object.entries(hobbies)) {
      const hotspot = page.locator(`.hobby[popovertarget="hobby-${id}"]`), pop = page.locator(`#hobby-${id}`);
      assert.equal(await hotspot.getAttribute('type'), 'button');
      assert.equal(await page.getByRole('button', { name: title, exact: true }).evaluate((el, t) => el.getAttribute('popovertarget') === t, `hobby-${id}`), true, `${id}: hotspot is labelled ${title}`);
      // Real tap points, not computed sizes: every point in the object's box opens it, and its own hit area is at least 44px each way.
      const hit = await hotspot.evaluate(btn => {
        btn.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        const box = btn.getBoundingClientRect(), at = (x, y) => document.elementFromPoint(x, y)?.closest('.hobby');
        let stolen = 0;
        for (let i = 1; i < 10; i++) for (let j = 1; j < 10; j++) if (at(box.left + box.width * i / 10, box.top + box.height * j / 10) !== btn) stolen++;
        const cx = box.left + box.width / 2, cy = box.top + box.height / 2;
        let x0 = cx, x1 = cx, y0 = cy, y1 = cy;
        while (at(x0 - 1, cy) === btn) x0--; while (at(x1 + 1, cy) === btn) x1++; while (at(cx, y0 - 1) === btn) y0--; while (at(cx, y1 + 1) === btn) y1++;
        return { stolen, w: x1 - x0, h: y1 - y0 };
      });
      assert.ok(hit.stolen === 0 && hit.w >= 44 && hit.h >= 44, `${name}/${id}: taps land on it with a 44px target (${JSON.stringify(hit)})`);
      assert.equal(await hotspot.evaluate(el => getComputedStyle(el).cursor), 'pointer');
      assert.equal(await hotspot.evaluate(el => getComputedStyle(el, '::before').content), 'none', `${id}: no glowing dot marks the object`);
      assert.equal(await hotspot.locator('.leader').count(), 1, `${id}: label has a leader line`);
      await hotspot.click();
      assert.ok(await pop.evaluate(el => el.matches(':popover-open')), `${name}/${id}: hotspot opens its card`);
      assert.equal(await pop.locator('h3').textContent(), title);
      assert.ok(await pop.evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && getComputedStyle(el).textAlign === 'center'; }), `${name}/${id}: card fits the screen, centered`);
      if (previous) assert.equal(await page.locator(`#hobby-${previous}`).evaluate(el => el.matches(':popover-open')), false, `${id}: only one card is open`);
      await page.waitForTimeout(350);
      await capture(page, `${name}-hobby-${id}.png`);
      if (id === 'running') { await page.mouse.click(4, 4); assert.equal(await pop.evaluate(el => el.matches(':popover-open')), false, 'A click outside closes the card'); previous = null; }
      else if (id === 'hair') { await page.keyboard.press('Escape'); assert.equal(await pop.evaluate(el => el.matches(':popover-open')), false, 'Escape closes the card'); previous = null; }
      else previous = id;
      // Next hotspot is clicked with this card open: the backdrop click closes it first, so close explicitly to keep the flow simple.
      if (previous) { await pop.locator('.book-close').click(); previous = null; }
    }
    assert.equal(await page.locator('.scene-room').evaluate(el => getComputedStyle(el).overflow), 'hidden', 'The room drawing (floorboards) is clipped to the scene');
    // Phones swipe across the room (it opens on the middle, with a hint); wider screens show it whole.
    const phone = options.viewport.width <= 560, scripted = name !== 'no-js';
    const pan = await page.locator('.scene').evaluate(el => ({ pans: el.scrollWidth > el.clientWidth + 1, hint: getComputedStyle(document.querySelector('.scene-hint')).display !== 'none' }));
    assert.deepEqual(pan, { pans: phone, hint: phone }, `${name}: the room pans only on phones, with a swipe hint (also without JavaScript)`);
    if (phone && scripted) {
      // Each edge fades only while it hides more of the room.
      const fades = () => page.locator('.scene').evaluate(el => [el.style.getPropertyValue('--fade-l'), el.style.getPropertyValue('--fade-r')]);
      await page.locator('.scene').evaluate(el => { el.scrollLeft = 0; el.dispatchEvent(new Event('scroll')); });
      assert.deepEqual(await fades(), ['0px', '28px'], `${name}: at the left end only the right edge fades`);
      await page.locator('.scene').evaluate(el => { el.scrollLeft = el.scrollWidth; el.dispatchEvent(new Event('scroll')); });
      assert.deepEqual(await fades(), ['28px', '0px'], `${name}: at the right end only the left edge fades`);
    }
    if (phone && options.hasTouch && scripted) {
      // A real touch swipe that starts on a toy (the belt) pans the room instead of being swallowed by the toy.
      const cdp = await context.newCDPSession(page);
      await page.locator('.scene').evaluate(el => { el.scrollLeft = el.scrollWidth; });
      const before = await page.locator('.scene').evaluate(el => el.scrollLeft);
      const k = await page.locator('.hobby[popovertarget="hobby-karate"]').boundingBox();
      const y = Math.round(k.y + k.height / 2), x = Math.round(Math.max(k.x + 4, Math.min(k.x + k.width - 4, 120)));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + i * 15, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(400);
      assert.ok(await page.locator('.scene').evaluate(el => el.scrollLeft) < before - 40, `${name}: a swipe starting on the belt pans the room`);
      assert.equal(await page.locator('#hobby-karate').evaluate(el => el.matches(':popover-open')), false, `${name}: the swipe does not open the card`);
      await cdp.detach();
    }
    // Phones (no hover) show every label; with a mouse they appear on hover or focus.
    // (Chrome's emulation can drop its no-hover state after earlier clicks, so a fresh page checks the default labels.)
    const fresh = await context.newPage();
    await fresh.goto(new URL('#interests', base).href, { waitUntil: 'networkidle' });
    const touch = await fresh.evaluate(() => matchMedia('(hover: none)').matches);
    assert.equal(touch, !!options.hasTouch, `${name}: hover is unavailable exactly on touch screens`);
    assert.equal(await fresh.locator('.hobby-name').evaluateAll(els => els.every(el => getComputedStyle(el).opacity === '1')), touch, `${name}: labels show by default only without hover`);
    if (touch) await fresh.locator('#interests .scene').screenshot({ path: join(evidence, `${name}-hobbies-labels.png`) });
    await fresh.close();
    if (!touch) {
      await page.locator('.hobby[popovertarget="hobby-sewing"]').hover();
      await page.waitForTimeout(500);
      assert.equal(await page.locator('.hobby[popovertarget="hobby-sewing"] .hobby-name').evaluate(el => getComputedStyle(el).opacity), '1', 'Hover shows the label');
      await page.locator('#interests .scene').screenshot({ path: join(evidence, `${name}-hobbies-hover.png`) });
      await page.mouse.move(2, 2);
    }
    // Keyboard: Tab reaches a hotspot with a visible focus treatment (label and traced outline), Enter opens its card.
    await page.locator('.hobby[popovertarget="hobby-karate"]').focus();
    await page.keyboard.press('Enter');
    assert.ok(await page.locator('#hobby-karate').evaluate(el => el.matches(':popover-open')), 'Enter opens a hobby card');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(450);
    assert.ok(await page.locator('.hobby[popovertarget="hobby-karate"]').evaluate(el => el.matches(':focus-visible') && getComputedStyle(el.querySelector('.hobby-name')).opacity === '1'), 'Focused hotspot shows its label');
    if (name !== 'no-js') {
      // Toys: dragging the belt swings it and does not open the card; the shoe slides; the needle stitches; a pawn hops;
      // the price tag drops each visit; three climbs leave a chalk mark; the yarn unrolls; the outlines trace once on arrival.
      if (name !== 'reduced') assert.ok(await page.locator('.scene').evaluate(el => el.classList.contains('shimmer')), 'Outlines shimmer once when the room shows');
      assert.equal(await page.locator('.hobby .trace').count() >= 8, true, 'Every object has a tracing outline');
      const drag = async (sel, part, prop) => {
        await page.locator(sel).evaluate(el => el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }));
        const b = await page.locator(sel).boundingBox();
        await page.mouse.move(b.x + b.width / 2, b.y + b.height * 0.7);
        await page.mouse.down();
        await page.mouse.move(b.x + b.width / 2 + 50, b.y + b.height * 0.7, { steps: 5 });
        assert.notEqual(await page.locator(`${sel} ${part}`).evaluate((el, p) => el.style[p], prop), '', `Dragging ${sel} moves it`);
        await page.mouse.up();
      };
      await drag('.hobby[popovertarget="hobby-karate"]', '.swing', 'rotate');
      assert.equal(await page.locator('#hobby-karate').evaluate(el => el.matches(':popover-open')), false, 'A drag does not open the card');
      await drag('.hobby[popovertarget="hobby-running"]', '.slide', 'translate');
      assert.equal(await page.locator('#hobby-running').evaluate(el => el.matches(':popover-open')), false, 'A shoe drag does not open the card');
      const stitches = () => page.locator('.stitch.on').count(), pawn = () => page.locator('.pawn').getAttribute('data-at');
      const [s0, p0] = [await stitches(), await pawn()];
      for (const id of ['sewing', 'board-game']) { await page.locator(`.hobby[popovertarget="hobby-${id}"]`).click(); await page.keyboard.press('Escape'); }
      assert.ok(await stitches() > s0, 'The sewing machine adds a stitch');
      assert.notEqual(await pawn(), p0, 'A pawn hops a square');
      await page.locator('.yarn').evaluate(el => el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }));
      const yarn = await page.locator('.yarn').boundingBox();
      await page.mouse.click(yarn.x + yarn.width * 0.3, yarn.y + yarn.height * 0.6);
      assert.notEqual(await page.locator('.yarn').evaluate(el => el.style.getPropertyValue('--unroll')), '', 'Tapping the basket unrolls the yarn');
      for (let i = 0; i < 3; i++) { await page.locator('.hobby[popovertarget="hobby-climbing"]').click(); await page.keyboard.press('Escape'); }
      assert.ok(await page.locator('.hobby[popovertarget="hobby-climbing"]').evaluate(el => el.classList.contains('found')), 'Three climbs leave a chalk mark');
      assert.notEqual(await page.locator('.price').textContent(), '$3', 'The thrift price tag drops after a visit');
      assert.match(await page.locator('.clock-m').evaluate(el => el.style.rotate), /deg$/, 'The wall clock is set to the visitor’s time');
      if (name === 'desktop') {
        // Turning reduced motion on mid-visit: the pawn still moves a square but without the hop, and the outlines stop tracing.
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.mouse.move(2, 2);
        await page.waitForTimeout(700); // let the earlier hop finish
        const p1 = await pawn();
        await page.locator('.hobby[popovertarget="hobby-board-game"]').hover();
        assert.notEqual(await pawn(), p1, 'With reduced motion the pawn still moves');
        assert.equal(await page.locator('.pawn').evaluate(el => el.getAnimations().length), 0, 'With reduced motion the pawn does not hop');
        assert.equal(await page.locator('.scene').evaluate(el => [...el.querySelectorAll('.trace')].filter(t => t.getAnimations().some(a => a.animationName === 'shimmer')).length), 0, 'With reduced motion the outlines do not trace');
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.mouse.move(2, 2);
      }
    }

    await redirectChecks(page);
    assert.deepEqual(errors, []);
    results.push({ scenario: name, status: 'passed', reveal: animated ? 'on scroll' : 'static', heldBack: heldBack.length, overflow: false, errors });
    await context.close();
}
async function intros() {
  const timed = [
    ['desktop', { viewport: { width: 1440, height: 1000 } }, 'wheel'],
    ['tablet', { viewport: { width: 820, height: 1180 }, hasTouch: true }, 'key'],
    ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, 'touch'],
    ['compact-auto', { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true }, 'auto'],
  ];
  const untimed = [
    ['reduced', { viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' }, 'wheel'],
    ['no-js', { viewport: { width: 390, height: 844 }, javaScriptEnabled: false }, 'none'],
    ['site-js-blocked', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, 'blocked'],
  ];
  // Masthead portrait with a slow site.js: the static image (already loaded) stays hidden until the swap, so it never
  // shows whole and then restarts its draw-in; the draw-in then runs from the start.
  const slowSiteJs = async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.addInitScript(skipIntro);
    const page = await context.newPage();
    // Hold site.js until the hidden image is asserted, then release it, so the check never races the swap.
    let release, held = new Promise(r => { release = r; });
    await page.route('**/site.js*', async route => { await held; await route.continue(); });
    await page.goto(base, { waitUntil: 'commit' });
    await page.waitForFunction(() => { const img = document.querySelector('.mark img'); return img && img.complete && img.naturalWidth > 0; }, null, { timeout: 4000 });
    const waiting = await page.evaluate(() => ({ swapped: !!document.querySelector('.mark svg'), opacity: getComputedStyle(document.querySelector('.mark img')).opacity }));
    assert.deepEqual(waiting, { swapped: false, opacity: '0' }, 'Static portrait stays hidden while site.js loads');
    release();
    await page.waitForFunction(() => document.querySelector('.mark svg'), null, { timeout: 6000 })
      .catch(() => { throw new Error('slow site.js: masthead portrait was never inlined'); });
    const p = await page.locator('.mark').evaluate(m => m.classList.contains('drawing') ? parseFloat(getComputedStyle(m).getPropertyValue('--p')) : null);
    assert.ok(p !== null && p < 0.5, `Portrait draws in from the start after a slow site.js (--p ${p})`);
    await context.close();
    results.push({ portrait: 'slow site.js', status: 'passed', hiddenUntilSwap: true });
  };
  await Promise.all([
    runChecks(timed.map(args => () => introChecks(...args)), 2),
    runChecks([...untimed.map(args => () => introChecks(...args)), slowSiteJs], 4),
  ]);
}
function railCases() {
  return [
    ['desktop', { viewport: { width: 1440, height: 1000 } }, true, true],
    ['tablet', { viewport: { width: 820, height: 1180 }, hasTouch: true }, true, true],
    ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, false, true],
    ['reduced-desktop', { viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' }, true, false],
  ].map(([label, options, pinned, animated]) => async () => {
    const railContext = await browser.newContext(options);
    await railChecks(railContext, label, pinned, animated);
    await railContext.close();
  });
}
function eggCases() {
  return [
    ['desktop', { viewport: { width: 1440, height: 1000 } }, false, true],
    ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, true, true],
    ['reduced-desktop', { viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' }, false, false],
  ].map(([label, options, touch, animated]) => async () => {
    const eggContext = await browser.newContext(options);
    await eggChecks(eggContext, label, touch, animated);
    await eggContext.close();
  });
}
function widthCases() {
  // A reduced-motion preference set after load still shows every section.
  const prefCheck = async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.addInitScript(skipIntro);
    const page = await context.newPage();
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await page.locator('.reveal').evaluateAll(els => els.filter(el => !el.closest('[hidden]') && getComputedStyle(el).opacity !== '1').length), 0);
    await context.close();
    results.push({ preferenceChange: 'reduced motion reveals everything', status: 'passed' });
  };
  // Every width: no sideways overflow or clipped header links, the header group centered with the portrait left and the text right (phones: portrait above, centered), the bar fits, and Other interests lists the hobbies.
  const sweepChecks = [360, 390, 620, 768, 820, 1024, 1180, 1240, 1440, 1920].map(width => async () => {
    const mobile = width < 700;
    const sized = await browser.newContext({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile });
    await sized.addInitScript(skipIntro);
    const page = await sized.newPage();
    await page.goto(base, { waitUntil: 'networkidle' });
    const r = await page.evaluate(() => {
      const mark = document.querySelector('.mark').getBoundingClientRect(), W = innerWidth;
      const outside = [...document.querySelectorAll('.masthead a, main h2, main h3, main p')].filter(el => { const b = el.getBoundingClientRect(); return b.width && (b.left < -1 || b.right > W + 1); }).length;
      const name = document.querySelector('.identity h1 a').getBoundingClientRect(), page = document.querySelector('.page').getBoundingClientRect(), who = document.querySelector('.who').getBoundingClientRect();
      const jump = document.querySelector('.jump');
      return { wide: document.documentElement.scrollWidth - W, outside, jumpScrolls: jump.scrollWidth > jump.clientWidth && getComputedStyle(jump).overflowX === 'auto' || jump.scrollWidth <= jump.clientWidth,
        mark: Math.round(mark.width), centered: W <= 560 ? Math.round(Math.abs((mark.left + mark.right) / 2 - (page.left + page.right) / 2)) : Math.round(Math.abs((mark.left - page.left) - (page.right - who.right))), right: W <= 560 ? mark.bottom <= who.top + 1 : mark.right <= who.left + 1 && mark.right < name.left, interests: [...document.querySelectorAll('#interests h3')].map(h => h.textContent),
        aboutEntries: document.querySelectorAll('#about article').length };
    });
    await page.evaluate(() => scrollTo(0, 2000));
    await page.waitForFunction(() => document.querySelector('.bar').classList.contains('on'), null, { timeout: 2000 });
    const barFits = await page.evaluate(() => { const bar = document.querySelector('.bar'); return [...bar.children].every(el => getComputedStyle(el).display === 'none' || el.getBoundingClientRect().right <= innerWidth + 1); });
    assert.ok(r.wide <= 0 && r.outside === 0 && r.jumpScrolls, `${width}px: no sideways overflow or clipped text (${JSON.stringify(r)})`);
    assert.ok(r.mark >= 80 && r.centered < 2 && r.right, `${width}px: header group is centered, portrait left (phones: above) and text right (${JSON.stringify(r)})`);
    assert.ok(barFits, `${width}px: header bar fits the screen`);
    assert.deepEqual(r.interests, ['Karate', 'Climbing', 'Running', 'Sewing', 'Fashion', 'Thrifting', 'Cutting hair', 'Board game design'], `${width}px: Other interests lists the hobbies`);
    assert.equal(r.aboutEntries, 0, `${width}px: those entries are no longer under About`);
    await page.evaluate(() => scrollTo(0, 0));
    await capture(page, `width-${width}-top.png`);
    await page.locator('#interests').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => [...document.querySelectorAll('#interests .reveal')].every(el => getComputedStyle(el).opacity === '1'), null, { timeout: 2500 });
    await capture(page, `width-${width}-interests.png`);
    await sized.close();
    results.push({ width, status: 'passed', mark: r.mark });
  });
  return [prefCheck, ...sweepChecks];
}
async function runChecks(checks, workers) {
  async function worker() {
    for (let check; (check = checks.shift());) await check();
  }
  await Promise.all(Array.from({ length: workers }, worker));
}
const workers = Math.max(1, Number(process.env.VERIFY_WORKERS) || (ci ? 6 : 4));
try {
  // Keep the time-sensitive first visit separate from homepage and book tab startup.
  const checks = scenarios.map(scenario => () => homeChecks(scenario));
  if (!linksOnly) {
    checks.push(...eggCases(), ...railCases(), ...widthCases());
    // The static no-JS page needs no animation sampling, so run it alongside the intro pass.
    const staticPage = checks.splice(scenarios.findIndex(({ name }) => name === 'no-js'), 1)[0];
    await Promise.all([staticPage(), intros().then(() => runChecks(checks, workers))]);
  } else {
    await runChecks(checks, workers);
  }
  await writeFile(join(evidence, 'results.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally { await browser.close(); }
