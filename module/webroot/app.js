'use strict';

const MODDIR = '/data/adb/modules/zeroxware_ota_guard';
const GUARD = `/system/bin/sh ${MODDIR}/bin/guard.sh`;
const KSU = typeof window.ksu === 'object' && window.ksu !== null ? window.ksu : null;
const BRIDGE = !!KSU && (typeof KSU.spawn === 'function' || typeof KSU.exec === 'function');
const PHRASE = 'lift the update protection';
const STEPS = 7;
const CANCELLED = 'Lifting cancelled. Protection stays on.';

const $ = (id) => document.getElementById(id);
let busy = false;
let removed = false;

/* ---------- helpers ---------- */

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

function fmtBytes(n) {
  n = Number(n) || 0;
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n} ${units[i]}`;
}

function fmtEpoch(sec) {
  if (!sec) return '—';
  const d = new Date(Number(sec) * 1000);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function shuffle(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3200);
}

function lastLine(res) {
  return (res.out || res.err || 'Done').trim().split('\n').pop();
}

/* Let the browser paint (spinners, "Refreshing…") before a call that may block the page. */
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

/* ---------- shell bridge ---------- */

let seq = 0;

/*
 * KernelSU-style WebUI bridge. ksu.spawn(command, argsJson, optionsJson, name) runs in the background and reports
 * through window[name].stdout/.stderr.emit('data', line) and window[name].emit('exit', code). ksu.exec(cmd,
 * optionsJson, name) blocks the page until the command ends and then calls window[name](code, stdout, stderr).
 * Every command here is a constant string, so nothing user-controlled reaches the shell.
 */
async function run(cmd, timeoutMs = 90000) {
  if (!BRIDGE) return mockRun(cmd);
  await nextFrame();
  if (typeof KSU.spawn === 'function') {
    try {
      return await spawnRun(cmd, timeoutMs);
    } catch (_) { /* fall back to exec */ }
  }
  return execRun(cmd);
}

function spawnRun(cmd, timeoutMs) {
  return new Promise((resolve, reject) => {
    const name = `__otaGuardSpawn_${Date.now()}_${seq++}`;
    const out = [];
    const err = [];
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
      // The bridge may still emit 'error' right after 'exit'; keep the object around for a moment.
      setTimeout(() => { delete window[name]; }, 2000);
    };
    const stream = (sink) => ({ emit: (ev, data) => { if (ev === 'data') sink.push(String(data)); } });
    window[name] = {
      stdin: { emit() {} },
      stdout: stream(out),
      stderr: stream(err),
      emit(ev, payload) {
        if (ev === 'exit') finish({ code: Number(payload), out: out.join('\n'), err: err.join('\n') });
        else if (ev === 'error' && !settled) finish({ code: -1, out: out.join('\n'), err: String(payload && payload.message || payload) });
      },
    };
    const timer = setTimeout(() => finish({ code: -1, out: out.join('\n'), err: `no answer in ${timeoutMs / 1000} s` }), timeoutMs);
    try {
      KSU.spawn(cmd, '[]', '{}', name);
    } catch (e) {
      settled = true;
      clearTimeout(timer);
      delete window[name];
      reject(e);
    }
  });
}

function execRun(cmd) {
  return new Promise((resolve) => {
    const name = `__otaGuardExec_${Date.now()}_${seq++}`;
    window[name] = (code, out, err) => {
      delete window[name];
      resolve({ code: Number(code), out: out || '', err: err || '' });
    };
    try {
      KSU.exec(cmd, '{}', name);
    } catch (e) {
      delete window[name];
      resolve({ code: -1, out: '', err: String(e) });
    }
  });
}

function parse(text) {
  const s = { ota_file: [], log: [] };
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const k = line.slice(0, i);
    const v = line.slice(i + 1);
    if (k === 'ota_file' || k === 'log') s[k].push(v);
    else if (!(k in s)) s[k] = v;
  }
  return s;
}

/* ---------- status rendering ---------- */

const REASONS = {
  install: 'module install',
  'late-load': 'root restored (module late-load.sh)',
  'late-load.d': 'root restored (late-load.d)',
  service: 'boot (service.sh)',
  action: 'Action button',
  webui: 'WebUI button',
  manual: 'by hand',
};

const UE = {
  UPDATE_STATUS_IDLE: 'idle',
  UPDATE_STATUS_CHECKING_FOR_UPDATE: 'checking for an update',
  UPDATE_STATUS_UPDATE_AVAILABLE: 'update found',
  UPDATE_STATUS_DOWNLOADING: 'downloading an update',
  UPDATE_STATUS_VERIFYING: 'verifying the package',
  UPDATE_STATUS_FINALIZING: 'finalizing the install',
  UPDATE_STATUS_UPDATED_NEED_REBOOT: 'installed, waiting for reboot',
  UPDATE_STATUS_REPORTING_ERROR_EVENT: 'reporting an error',
  UPDATE_STATUS_ATTEMPTING_ROLLBACK: 'rolling back',
  UPDATE_STATUS_DISABLED: 'disabled',
  UPDATE_STATUS_CLEANUP_PREVIOUS_UPDATE: 'cleaning up',
};
const UE_STOPPABLE = new Set([
  'UPDATE_STATUS_CHECKING_FOR_UPDATE', 'UPDATE_STATUS_UPDATE_AVAILABLE', 'UPDATE_STATUS_DOWNLOADING',
  'UPDATE_STATUS_VERIFYING', 'UPDATE_STATUS_FINALIZING', 'UPDATE_STATUS_UPDATED_NEED_REBOOT',
]);

function row(level, title, stateText, details, extra) {
  return h('div', { class: `row ${level}` },
    h('span', { class: 'dot', 'aria-hidden': 'true' }),
    h('div', { class: 'row-title' }, title),
    h('span', { class: 'row-state' }, stateText),
    h('div', { class: 'row-detail' }, details.filter(Boolean).map((d) => h('p', {}, d))),
    extra ? h('div', { class: 'row-extra' }, extra) : null,
  );
}

function render(s) {
  const root = s.root_uid === '0';
  const override = s.override === '1';
  const onDisk = s.prop_debug_disk === '1' && s.prop_addr_disk === '1';
  const fw4 = s.fw4 === '1';
  const fw6 = s.fw6 === '1';
  const thisBoot = s.applied_this_boot === '1';
  const files = s.ota_file.map((line) => {
    const parts = line.split('|');
    const mtime = parts.pop();
    const size = parts.pop();
    return { path: parts.join('|'), size, mtime };
  });

  let overall = ['bad', 'Not protected'];
  if (override && onDisk && fw4 && fw6) overall = ['ok', 'Protected'];
  else if (override || fw4 || fw6) overall = ['warn', 'Partial'];
  if (files.length || UE_STOPPABLE.has(s.ue_status)) overall = ['bad', 'Update present!'];
  const pill = $('overall');
  pill.className = `pill ${overall[0]}`;
  pill.textContent = overall[1];

  const prot = [];
  prot.push(row(root ? 'ok' : 'bad', 'Root', root ? 'Yes' : 'No', [
    root ? `uid 0, ${s.root_impl || 'unknown root'}, SELinux ${s.selinux || '?'}` : `Commands do not run as root (uid ${s.root_uid || '?'}).`,
    s.late_load_d === '1' ? 'Temporary root (late-load.d): after a reboot you restore root yourself, and that is when the module re-applies its network block.' : null,
  ]));

  let srvLevel = 'bad';
  let srvState = 'Off';
  if (override && onDisk) { srvLevel = 'ok'; srvState = 'On'; }
  else if (override) { srvLevel = 'warn'; srvState = 'Memory only'; }
  prot.push(row(srvLevel, 'Debug server override', srvState, [
    h('code', {}, `persist.sys.u.debug = ${s.prop_debug || '—'}`),
    h('code', {}, `persist.sys.u.server.addr = ${s.prop_addr || '—'}`),
    override && onDisk ? 'Saved in /data/property, so it survives reboots even without root. Update checks, early-access and beta queries go to 127.0.0.1.' : null,
    override && !onDisk ? 'Not found in /data/property, so it will be gone after a reboot. Tap “Apply again”.' : null,
    !override ? 'The updater talks to the real vivo servers.' : null,
  ]));

  const fwLevel = fw4 && fw6 ? 'ok' : fw4 || fw6 ? 'warn' : 'bad';
  prot.push(row(fwLevel, 'Updater network block (root)', fw4 && fw6 ? 'On' : fw4 || fw6 ? 'Partial' : 'Off', [
    `uid ${s.upd_uid || '?'}: IPv4 ${fw4 ? 'blocked' : 'open'}, IPv6 ${fw6 ? 'blocked' : 'open'}. Packets rejected: ${s.fw4_pkts || 0} / ${s.fw6_pkts || 0}.`,
    'The rule lasts until reboot; the module puts it back whenever root is available again.',
  ]));

  let bootLevel = 'warn';
  let bootState = 'Not run';
  if (s.last_result === 'fail') { bootLevel = 'bad'; bootState = 'Errors'; }
  else if (thisBoot && s.last_result === 'ok') { bootLevel = 'ok'; bootState = 'Clean'; }
  prot.push(row(bootLevel, 'Restore after reboot', bootState, [
    s.last_time ? `Last run: ${s.last_time}, ${REASONS[s.last_reason] || s.last_reason || '?'}${thisBoot ? ' (this boot)' : ' (before the last reboot)'}.` : 'The module has never applied its blocks.',
    s.last_errors ? `Failed: ${s.last_errors}` : null,
    !thisBoot ? `Nothing ran in this boot yet: root is not restored, or the boot hooks did not reach the module.${override ? ' The server override still works.' : ''}` : null,
    `Restore hooks: late-load.d ${s.hook_shim === '1' ? 'yes' : 'no'}, module late-load.sh ${s.hook_late_load === '1' ? 'yes' : 'no'}.`,
  ]));
  $('protection').replaceChildren(...prot);

  const upd = [];
  const otaExtra = files.length
    ? h('div', {},
      h('ul', { class: 'files' }, files.map((f) => h('li', {},
        h('div', { class: 'name' }, f.path),
        h('div', { class: 'meta' }, `${fmtBytes(f.size)} · ${fmtEpoch(f.mtime)}`)))),
      h('button', { class: 'btn btn-solid-danger btn-block', type: 'button', onclick: () => confirmOtaClean(files) }, 'Delete update files'))
    : null;
  upd.push(row(files.length ? 'bad' : 'ok', 'OTA folder', files.length ? plural(files.length, 'file') : 'Empty', [
    files.length
      ? `${fmtBytes(s.ota_bytes)} downloaded to /data/ota_package. The files can be deleted while update_engine is idle.`
      : 'No downloaded updates in /data/ota_package (OTAPackage, VGCPackage).',
  ], otaExtra));

  const ue = s.ue_status || '';
  let ueLevel = 'ok';
  if (!ue) ueLevel = 'warn';
  else if (ue !== 'UPDATE_STATUS_IDLE') ueLevel = 'bad';
  const pct = ue === 'UPDATE_STATUS_DOWNLOADING' && s.ue_progress ? ` ${Math.round(Number(s.ue_progress) * 100)}%` : '';
  upd.push(row(ueLevel, 'update_engine', capitalize(ue ? (UE[ue] || ue) + pct : 'no answer'), [
    ue ? h('code', {}, ue) : 'update_engine_client did not answer within 2 s.',
    ue === 'UPDATE_STATUS_UPDATED_NEED_REBOOT' ? 'The update is already written to the other slot! Do not reboot. Tap “Stop installation” to reset the slot switch.' : null,
  ], UE_STOPPABLE.has(ue)
    ? h('button', { class: 'btn btn-solid-danger btn-block', type: 'button', onclick: () => confirmUeStop(ue) }, 'Stop installation')
    : null));

  const sameVer = s.upd_version && s.upd_version === s.upd_checked;
  const autoDl = { '-11': 'off', 11: 'on', null: 'default' }[s.auto_dl] || s.auto_dl || '?';
  const smart = { 0: 'off', 1: 'on', null: 'default' }[s.smart_install] || s.smart_install || '?';
  upd.push(row(sameVer ? 'ok' : 'warn', 'vivo updater', s.upd_version || '?', [
    `com.bbk.updater is ${s.upd_disabled === '1' ? 'disabled' : s.upd_pids ? 'running' : 'not running'}. Auto download: ${autoDl}. Smart install: ${smart}.`,
    sameVer
      ? `The server override was verified on this version (${s.upd_checked}).`
      : `The server override was verified on ${s.upd_checked}, but this is ${s.upd_version || 'unknown'}. The updater changed, so re-check the override. The network block works with any version.`,
  ]));
  $('update').replaceChildren(...upd);

  $('log').textContent = s.log.length ? s.log.join('\n') : 'The log is empty.';
  $('foot').textContent = `Module ${s.module_version || '?'} · firmware ${s.fw_version || '?'} · slot ${(s.slot || '?').replace('_', '')} · status at ${s.time || '?'}`;
}

function renderError(res) {
  const pill = $('overall');
  pill.className = 'pill bad';
  pill.textContent = 'No answer';
  const msg = res.err || res.out || `exit code ${res.code}`;
  $('protection').replaceChildren(row('bad', 'Root', 'No', [
    'No status: the WebUI has no root access, or the module is broken.',
    h('code', {}, msg.trim().slice(0, 400)),
  ]));
  $('update').replaceChildren();
}

async function refresh(quiet) {
  if (removed || busy) return;
  setBusy(true);
  if (!quiet) $('refresh').textContent = 'Refreshing…';
  const res = await run(`${GUARD} status`);
  $('refresh').textContent = 'Refresh';
  setBusy(false);
  if (removed) return;
  if (res.code !== 0 || !/^v=1$/m.test(res.out)) {
    renderError(res);
    return;
  }
  render(parse(res.out));
}

function setBusy(on) {
  busy = on;
  for (const id of ['refresh', 'apply', 'lift']) $(id).disabled = on || removed;
}

/* ---------- sheet ---------- */

let onSheetClose = null;
let sheetGen = 0;
let returnFocus = null;

function openSheet(title, nodes, { step = 0, onClose = null } = {}) {
  sheetGen++;
  const prog = $('sheet-progress');
  if (step) {
    const bars = [];
    for (let i = 1; i <= STEPS; i++) bars.push(h('i', { class: i <= step ? 'done' : '' }));
    prog.replaceChildren(...bars, h('span', {}, `Step ${step} of ${STEPS}`));
  } else {
    prog.replaceChildren();
  }
  const body = $('sheet-body');
  body.style.pointerEvents = '';
  $('sheet-title').textContent = title;
  body.replaceChildren(...nodes);
  onSheetClose = onClose;
  if ($('sheet').hidden) {
    returnFocus = document.activeElement;
    $('sheet').hidden = false;
    $('app').inert = true;
  }
  $('sheet-close').hidden = onClose === false;
  $('sheet-title').focus();
  return sheetGen;
}

function closeSheet() {
  sheetGen++;
  $('sheet').hidden = true;
  $('sheet-body').replaceChildren();
  $('sheet-body').style.pointerEvents = '';
  $('app').inert = false;
  onSheetClose = null;
  if (returnFocus && document.contains(returnFocus) && !returnFocus.disabled) returnFocus.focus();
  returnFocus = null;
}

function cancelSheet() {
  if ($('sheet').hidden || onSheetClose === false) return;
  const cb = onSheetClose;
  closeSheet();
  if (typeof cb === 'function') cb();
}

$('sheet-close').addEventListener('click', cancelSheet);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') cancelSheet(); });

/* A step's buttons can appear where the previous step's button was; ignore taps for a moment. */
function guardTaps(ms = 700) {
  const body = $('sheet-body');
  const gen = sheetGen;
  body.style.pointerEvents = 'none';
  setTimeout(() => { if (gen === sheetGen) body.style.pointerEvents = ''; }, ms);
}

/* ---------- simple confirmations ---------- */

function confirmOtaClean(files) {
  if (busy) return;
  openSheet('Delete update files?', [
    h('p', { class: 'lead' }, `${plural(files.length, 'file')} will be deleted. The updater can download them again only if it reaches its servers.`),
    h('div', { class: 'plan' }, files.map((f) => `${f.path}  (${fmtBytes(f.size)})`).join('\n')),
    h('button', { class: 'btn btn-solid-danger btn-block', type: 'button', onclick: doOtaClean }, 'Delete'),
    h('button', { class: 'btn btn-quiet btn-block', type: 'button', onclick: closeSheet }, 'Cancel'),
  ]);
}

async function doOtaClean() {
  openSheet('Deleting…', [h('div', { class: 'spinner', role: 'progressbar', 'aria-label': 'Deleting' })], { onClose: false });
  setBusy(true);
  const res = await run(`${GUARD} ota-clean`);
  setBusy(false);
  closeSheet();
  toast(lastLine(res));
  refresh(true);
}

function confirmUeStop(ue) {
  if (busy) return;
  const revert = ue === 'UPDATE_STATUS_UPDATED_NEED_REBOOT';
  openSheet('Stop installation?', [
    h('p', { class: 'lead' }, revert
      ? 'update_engine already wrote the update to the other slot. Resetting cancels the slot switch, so the current firmware boots after a restart.'
      : 'Sends update_engine a cancel command. Files downloaded so far stay in the OTA folder; delete them separately.'),
    h('button', { class: 'btn btn-solid-danger btn-block', type: 'button', onclick: doUeStop }, revert ? 'Reset update' : 'Stop'),
    h('button', { class: 'btn btn-quiet btn-block', type: 'button', onclick: closeSheet }, 'Cancel'),
  ]);
}

async function doUeStop() {
  openSheet('Stopping…', [h('div', { class: 'spinner', role: 'progressbar', 'aria-label': 'Stopping' })], { onClose: false });
  setBusy(true);
  const res = await run(`${GUARD} ue-stop`);
  setBusy(false);
  closeSheet();
  toast(lastLine(res));
  refresh(true);
}

/* ---------- lift wizard: seven confirmations of six kinds ---------- */

const cancelled = () => toast(CANCELLED);

function abortLift(why) {
  closeSheet();
  toast(why || CANCELLED);
}

async function startLift() {
  if (busy || removed) return;
  setBusy(true);
  const plan = await run(`${GUARD} lift --dry-run`);
  setBusy(false);
  if (plan.code !== 0 || !plan.out.trim()) {
    toast(`Could not read the lift plan: ${lastLine(plan)}`);
    return;
  }
  const steps = [stepUnderstand, stepHold, stepSlide, stepPhrase, stepMath, stepSure, stepReallySure];
  let current = 0;
  let gen = 0;
  // Each step gets its own one-shot "next": a second call, or a call after the sheet was closed or moved on, is ignored.
  const show = (index) => {
    current = index;
    let used = false;
    const next = () => {
      if (used || current !== index || gen !== sheetGen || $('sheet').hidden) return;
      used = true;
      if (index + 1 < steps.length) show(index + 1);
    };
    steps[index](index + 1, next, plan.out.trim());
    gen = sheetGen;
  };
  show(0);
}

function stepUnderstand(n, next, planText) {
  const boxes = [
    'I understand the updater will see new firmware right away, including early-access builds.',
    'I understand that once a download starts, the vivo updater offers no way to cancel it.',
    'I understand the module will be removed and protection must be set up again.',
  ].map((text) => h('label', { class: 'check' }, h('input', { type: 'checkbox', onchange: sync }), h('span', {}, text)));
  const go = h('button', { class: 'btn btn-solid-danger btn-block', type: 'button', disabled: true, onclick: next }, 'Next');
  function sync() { go.disabled = !boxes.every((b) => b.querySelector('input').checked); }
  openSheet('What will be done', [
    h('p', {}, 'The module will run:'),
    h('div', { class: 'plan' }, planText),
    ...boxes,
    h('div', { class: 'gap' }),
    go,
  ], { step: n, onClose: cancelled });
}

function stepHold(n, next) {
  const DURATION = 5000;
  const IDLE = 'Hold for 5 seconds';
  const fill = h('span', { class: 'hold-fill' });
  const label = h('span', { class: 'hold-label' }, IDLE);
  const btn = h('button', { class: 'hold', type: 'button', 'aria-label': 'Press and hold for 5 seconds' }, fill, label);
  let start = 0;
  let raf = 0;
  let holding = false;
  let done = false;
  const reset = () => {
    holding = false;
    cancelAnimationFrame(raf);
    btn.classList.remove('holding');
    if (done) return;
    fill.style.transform = 'scaleX(0)';
    label.textContent = IDLE;
  };
  const tick = (t) => {
    if (!holding) return;
    const p = Math.min(1, (t - start) / DURATION);
    fill.style.transform = `scaleX(${p})`;
    if (p >= 1) {
      done = true;
      reset();
      label.textContent = 'Done';
      setTimeout(next, 250);
      return;
    }
    label.textContent = `Keep holding… ${Math.ceil((DURATION - (t - start)) / 1000)}`;
    raf = requestAnimationFrame(tick);
  };
  const begin = () => {
    if (done || holding) return;
    holding = true;
    btn.classList.add('holding');
    start = performance.now();
    raf = requestAnimationFrame(tick);
  };
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { btn.setPointerCapture(e.pointerId); } catch (_) { /* old WebView */ }
    begin();
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) btn.addEventListener(ev, reset);
  btn.addEventListener('keydown', (e) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (!e.repeat) begin();
  });
  btn.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') reset(); });
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  openSheet('Hold the button', [
    h('p', {}, 'Let go early and the count starts over. With a keyboard, hold Space.'),
    btn,
  ], { step: n, onClose: () => { done = true; reset(); cancelled(); } });
  guardTaps();
}

function stepSlide(n, next) {
  const fill = h('div', { class: 'slide-fill' });
  const label = h('span', { class: 'slide-label', 'aria-hidden': 'true' }, 'Slide to the end →');
  const thumb = h('div', {
    class: 'slide-thumb', role: 'slider', tabindex: '0', 'aria-label': 'Slide to the end to confirm',
    'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0',
  }, '→');
  const track = h('div', { class: 'slide' }, fill, label, thumb);
  let dragging = false;
  let done = false;
  let startX = 0;
  let x = 0;
  let max = 1;
  const measure = () => { max = Math.max(1, track.clientWidth - thumb.offsetWidth - 8); };
  const set = (v) => {
    thumb.style.transform = `translateX(${v}px)`;
    fill.style.width = `${v + 64}px`;
    label.style.opacity = String(Math.max(0, 1 - v / (max * 0.6)));
    thumb.setAttribute('aria-valuenow', String(Math.round((v / max) * 100)));
  };
  const finish = () => {
    done = true;
    set(max);
    thumb.textContent = '✓';
    setTimeout(next, 250);
  };
  thumb.addEventListener('pointerdown', (e) => {
    if (done) return;
    e.preventDefault();
    dragging = true;
    measure();
    startX = e.clientX - x;
    try { thumb.setPointerCapture(e.pointerId); } catch (_) { /* old WebView */ }
    track.classList.add('dragging');
  });
  thumb.addEventListener('pointermove', (e) => {
    if (!dragging || done) return;
    x = Math.max(0, Math.min(max, e.clientX - startX));
    set(x);
  });
  const end = () => {
    if (!dragging || done) return;
    dragging = false;
    track.classList.remove('dragging');
    if (x >= max * 0.97) {
      finish();
    } else {
      x = 0;
      set(0);
    }
  };
  thumb.addEventListener('pointerup', end);
  thumb.addEventListener('pointercancel', end);
  thumb.addEventListener('keydown', (e) => {
    if (done || !['ArrowRight', 'ArrowLeft', 'End', 'Home'].includes(e.key)) return;
    e.preventDefault();
    measure();
    if (e.key === 'End') x = max;
    else if (e.key === 'Home') x = 0;
    else x = Math.max(0, Math.min(max, x + (e.key === 'ArrowRight' ? 0.1 : -0.1) * max));
    set(x);
    if (x >= max * 0.97) finish();
  });
  openSheet('Slide to confirm', [
    h('p', {}, 'Drag all the way to the edge. Stop short and it slides back.'),
    track,
  ], { step: n, onClose: () => { done = true; cancelled(); } });
  guardTaps();
}

function stepPhrase(n, next) {
  const norm = (v) => v.toLowerCase().replace(/\s+/g, ' ').trim();
  const input = h('input', {
    class: 'field', type: 'text', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
    placeholder: 'Type the phrase yourself', 'aria-label': `Type: ${PHRASE}`,
  });
  const hint = h('div', { class: 'hint', 'aria-live': 'polite' }, 'Pasting is disabled.');
  const go = h('button', { class: 'btn btn-solid-danger btn-block', type: 'button', disabled: true, onclick: next }, 'Confirm');
  const block = (e) => {
    e.preventDefault();
    hint.textContent = 'No pasting. Type it by hand.';
    hint.className = 'hint wrong';
  };
  input.addEventListener('paste', block);
  input.addEventListener('drop', block);
  input.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop' || e.inputType === 'insertFromYank') block(e);
  });
  input.addEventListener('input', () => {
    const ok = norm(input.value) === PHRASE;
    go.disabled = !ok;
    input.classList.toggle('good', ok);
    if (ok) { hint.textContent = 'Matches.'; hint.className = 'hint'; }
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) next(); });
  openSheet('Type the confirmation', [
    h('p', {}, 'Type this phrase:'),
    h('div', { class: 'phrase' }, PHRASE),
    input,
    hint,
    go,
  ], { step: n, onClose: cancelled });
  guardTaps();
}

function stepMath(n, next) {
  let a = 0;
  let b = 0;
  let solved = false;
  const task = h('div', { class: 'math' });
  const input = h('input', {
    class: 'field', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'Answer', 'aria-label': 'Answer',
  });
  const hint = h('div', { class: 'hint', 'aria-live': 'polite' }, '');
  const roll = () => {
    a = 13 + Math.floor(Math.random() * 37);
    b = 13 + Math.floor(Math.random() * 37);
    task.textContent = `${a} + ${b} = ?`;
    input.value = '';
  };
  const check = () => {
    if (solved) return;
    const answer = input.value.trim();
    if (answer !== '' && Number(answer) === a + b) {
      solved = true;
      input.classList.add('good');
      setTimeout(next, 200);
      return;
    }
    input.classList.remove('wrong');
    void input.offsetWidth;
    input.classList.add('wrong');
    hint.textContent = 'Wrong. Here is another one.';
    hint.className = 'hint wrong';
    roll();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') check(); });
  roll();
  openSheet('Solve this', [
    h('p', {}, 'Lifting protection needs a clear head.'),
    task,
    input,
    hint,
    h('button', { class: 'btn btn-solid-danger btn-block', type: 'button', onclick: check }, 'Check'),
  ], { step: n, onClose: cancelled });
  guardTaps();
}

function stepSure(n, next) {
  let left = 5;
  let timer = 0;
  const yes = h('button', {
    class: 'btn btn-solid-danger', type: 'button', disabled: true, onclick: () => { clearInterval(timer); next(); },
  }, `Yes, I am sure (${left})`);
  const no = h('button', {
    class: 'btn btn-primary', type: 'button', onclick: () => { clearInterval(timer); abortLift(); },
  }, 'No, keep protection');
  const gen = openSheet('Are you sure?', [
    h('p', { class: 'lead' }, 'Without protection the vivo updater may download and install an update on its own. Firmware cannot be rolled back on a locked bootloader.'),
    h('div', { class: 'choices' }, shuffle([yes, no])),
  ], { step: n, onClose: () => { clearInterval(timer); cancelled(); } });
  timer = setInterval(() => {
    if (gen !== sheetGen) { clearInterval(timer); return; }
    left--;
    if (left > 0) {
      yes.textContent = `Yes, I am sure (${left})`;
    } else {
      clearInterval(timer);
      yes.textContent = 'Yes, I am sure';
      yes.disabled = false;
    }
  }, 1000);
}

function stepReallySure(n, next) {
  const wrong = ['Nope', 'Keep protection', 'Changed my mind'];
  let answered = false;
  const pick = (fn) => () => {
    if (answered) return;
    answered = true;
    fn();
  };
  const buttons = shuffle([
    ...wrong.map((t) => h('button', { class: 'btn btn-quiet', type: 'button', disabled: true, onclick: pick(() => abortLift(`“${t}”: lifting cancelled. Protection stays on.`)) }, t)),
    h('button', { class: 'btn btn-quiet', type: 'button', disabled: true, onclick: pick(doLift) }, 'Really, really sure'),
  ]);
  const gen = openSheet('Really, really sure?', [
    h('p', { class: 'lead' }, 'Last question. The buttons are shuffled and unlock in 3 seconds. Any answer except “Really, really sure” cancels.'),
    h('div', { class: 'choices' }, buttons),
  ], { step: n, onClose: cancelled });
  setTimeout(() => {
    if (gen !== sheetGen) return;
    for (const b of buttons) b.disabled = false;
  }, 3000);
}

async function doLift() {
  openSheet('Lifting protection…', [h('div', { class: 'spinner', role: 'progressbar', 'aria-label': 'Lifting' })], { onClose: false });
  setBusy(true);
  const res = await run(`${GUARD} lift --yes`, 120000);
  setBusy(false);
  const out = [res.out, res.err].filter(Boolean).join('\n').trim() || `exit code ${res.code}`;
  if (res.code === 0) {
    removed = true;
    $('removed').hidden = false;
    for (const b of document.querySelectorAll('main button')) b.disabled = true;
    const pill = $('overall');
    pill.className = 'pill bad';
    pill.textContent = 'Lifted';
    openSheet('Protection lifted', [
      h('p', { class: 'lead' }, 'The server override and the network block are gone, and the module is removed. The updater sees new firmware again.'),
      h('div', { class: 'out' }, out),
      h('button', { class: 'btn btn-quiet btn-block', type: 'button', onclick: closeSheet }, 'Close'),
    ]);
  } else {
    openSheet('Lifting did not finish', [
      h('p', { class: 'lead' }, 'Some steps failed, so the module was kept. Module output:'),
      h('div', { class: 'out' }, out),
      h('button', { class: 'btn btn-quiet btn-block', type: 'button', onclick: () => { closeSheet(); refresh(); } }, 'Refresh status'),
    ]);
  }
}

/* ---------- demo data for a browser without the KernelSU bridge ---------- */

const mock = {
  files: location.hash.includes('ota')
    ? [['/data/ota_package/OTAPackage/update.zip', 6871234567, 1796380000], ['/data/ota_package/OTAPackage/payload_properties.txt', 154, 1796380010]]
    : [],
  ue: location.hash.includes('ota') ? 'UPDATE_STATUS_DOWNLOADING 0.4210' : 'UPDATE_STATUS_IDLE 0',
  broken: location.hash.includes('bad'),
};

function mockStatus() {
  const bad = mock.broken;
  const lines = [
    'v=1', `time=${new Date().toLocaleString('sv-SE')}`, 'boot=demo', 'uptime=5120', 'root_uid=0', 'root_ctx=u:r:ksu:s0',
    'root_impl=ksud 1.0.0', 'selinux=Enforcing', 'late_load_d=1', 'fw_version=PD0000_A_16.1.10.5', 'slot=_a',
    'upd_uid=10149', `upd_version=${bad ? '4.9.40.0' : '4.9.32.1'}`, 'upd_checked=4.9.32.1', 'upd_pids=6123', 'upd_disabled=0',
    'prop_debug=true', 'prop_addr=https://127.0.0.1/', 'prop_debug_disk=1', `prop_addr_disk=${bad ? 0 : 1}`, 'override=1',
    'fw4=1', `fw6=${bad ? 0 : 1}`, 'fw4_pkts=37', 'fw6_pkts=0', 'auto_dl=-11', 'smart_install=0',
    'last_time=2026-12-04 10:12:31', 'last_epoch=1796379151', 'last_boot=demo', `last_reason=${bad ? 'service' : 'late-load.d'}`,
    'last_uid=10149', `last_result=${bad ? 'fail' : 'ok'}`, `last_errors=${bad ? 'ip6tables' : ''}`, 'applied_this_boot=1',
    'hook_late_load=1', `hook_shim=${bad ? 0 : 1}`, `module_dir=${MODDIR}`, 'module_version=v1.0',
    ...mock.files.map((f) => `ota_file=${f.join('|')}`),
    `ota_count=${mock.files.length}`, `ota_bytes=${mock.files.reduce((n, f) => n + f[1], 0)}`,
    `ue_status=${mock.ue.split(' ')[0]}`, `ue_progress=${mock.ue.split(' ')[1]}`,
    'log=2026-12-04 10:12:31 apply(late-load.d): ok', 'log=2026-12-04 10:20:02 apply(webui): ok',
  ];
  return lines.join('\n');
}

function mockRun(cmd) {
  const reply = (out, code = 0, ms = 500) => new Promise((r) => setTimeout(() => r({ code, out, err: '' }), ms));
  if (cmd.endsWith(' status')) return reply(mockStatus());
  if (cmd.includes(' apply')) return reply('', 0, 700);
  if (cmd.includes(' ota-clean')) {
    if (!mock.ue.startsWith('UPDATE_STATUS_IDLE')) return reply('update_engine is busy (UPDATE_STATUS_DOWNLOADING). Stop the installation first.', 2);
    const n = mock.files.length;
    mock.files = [];
    return reply(`Deleted ${n} file(s), 0 left.`);
  }
  if (cmd.includes(' ue-stop')) {
    mock.ue = 'UPDATE_STATUS_IDLE 0';
    return reply('update_engine: UPDATE_STATUS_DOWNLOADING -> UPDATE_STATUS_IDLE');
  }
  const plan = [
    'iptables: remove REJECT for uid 10149',
    'ip6tables: remove REJECT for uid 10149',
    '/data/adb/ksu/bin/resetprop -p -d persist.sys.u.server.addr',
    '/data/adb/ksu/bin/resetprop -p -d persist.sys.u.debug',
    'rm -f /data/adb/late-load.d/70-zeroxware-ota-guard.sh',
    `rm -rf ${MODDIR}`,
    'rm -rf /data/adb/zeroxware_ota_guard',
  ];
  if (cmd.includes(' lift --dry-run')) return reply(plan.map((l) => `• ${l}`).join('\n'));
  if (cmd.includes(' lift --yes')) {
    return reply([...plan.map((l) => `> ${l}`), 'Done: the updater can reach its servers again.', '(demo: nothing was actually run)'].join('\n'), 0, 1500);
  }
  return reply('', 1);
}

/* ---------- wiring ---------- */

$('refresh').addEventListener('click', () => refresh());
$('apply').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  $('apply').textContent = 'Applying…';
  const res = await run(`${GUARD} apply webui`);
  $('apply').textContent = 'Apply again';
  setBusy(false);
  toast(res.code === 0 ? 'Protection applied with no errors.' : 'Applied with errors. See the status.');
  refresh(true);
});
$('lift').addEventListener('click', startLift);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && $('sheet').hidden) refresh(true);
});

$('demo').hidden = BRIDGE;
refresh();
