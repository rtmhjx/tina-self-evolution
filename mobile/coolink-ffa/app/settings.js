/**
 * The settings page and the computers page. A setting is its name, its control and a line on what the choice means; names
 * and lines are the ones Coopanion's 「习惯」 page uses. A row with a switch is pressed anywhere, as on any phone.
 */
import { parsePairUri } from './endpoint.js';
import { DEFAULT_HUB_URL } from './ffa.js';
import { esc } from './talk.js';
import { T as S } from './text.js';

const el = (cls, html = '', tag = 'div') => { const n = document.createElement(tag); n.className = cls; n.innerHTML = html; return n; };
const button = (cls, html, go) => { const b = el(cls, html, 'button'); b.type = 'button'; b.addEventListener('click', go); return b; };
const sec = (title, ...nodes) => { const s = el('sec', `<h3>${title}</h3>`, 'section'); s.append(...nodes); return s; };

export function createSettings({ icons, store, link, ffa, ota, apply, open, can, version }) {
  const page = el('page settings', '<div class="p-body scroll"></div>');
  page.dataset.page = 'settings';
  const body = page.firstChild;
  const words = (name, hint) => `<span class="w"><b>${name}</b>${hint ? `<small>${hint}</small>` : ''}</span>`;
  const toggle = (name, on, hint, flip, off = false) => { const r = button('set', `${words(name, hint)}<span class="switch"><i></i></span>`, () => { flip(); draw(); }); r.setAttribute('role', 'switch'); r.setAttribute('aria-checked', String(on)); r.disabled = off; return r; };
  const flag = (name, key, hint) => toggle(name, store.get()[key], hint, () => apply({ [key]: !store.get()[key] }));
  /** `hint` says what the choice in force means. */
  const pick = (name, values, key, hint = '') => {
    const r = el('set stack', `<b>${name}</b><div class="seg" role="radiogroup" aria-label="${name}"></div>${hint ? `<small>${hint}</small>` : ''}`), box = r.querySelector('.seg');
    for (const [id, label] of Object.entries(values)) { const b = button('', label, () => { apply({ [key]: id }); draw(); }), on = id === store.get()[key]; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(on)); box.append(b); }
    return r;
  };

  const market = el('ffa-box');
  let marketState;
  function marketPanel() {
    if (marketState === link.state) return market;
    const snapshot = marketState = link.state;
    const result = el('ffa-box');
    result.setAttribute('aria-live', 'polite');
    const refresh = button('d-pill', '浏览只读市场', async () => {
      refresh.disabled = true;
      result.textContent = '正在读取…';
      try {
        const groups = await link.market();
        if (snapshot !== link.state) return;
        result.replaceChildren();
        for (const { title, items, partial, note } of groups) {
          const hint = note || (items.length ? items.length + ' 项' : '暂无条目');
          result.append(el('scan', title + ' · ' + hint + (partial ? '（部分结果）' : '')));
          for (const item of items) {
            const details = el('', '', 'details');
            const summary = el('', '', 'summary');
            summary.textContent = [item.label, item.version, item.status].filter(Boolean).join(' · ');
            details.append(summary);
            for (const line of [item.id, item.worldId, item.description, ...item.caps].filter(Boolean)) {
              const text = el('scan');
              text.textContent = line;
              details.append(text);
            }
            if (!item.caps.length) details.append(el('scan', '未提供能力清单'));
            result.append(details);
          }
        }
      } catch {
        result.textContent = '连接已变化，请重新读取';
      } finally {
        refresh.disabled = false;
        refresh.textContent = '刷新目录';
      }
    });
    market.style.overflowWrap = 'anywhere';
    market.replaceChildren(el('scan', '本机 App World · 对话、提问、形象动作。展开条目查看声明，浏览不会授予权限。'));
    if (snapshot.phase === 'connected' && link.market) market.append(refresh, result);
    else market.append(el('scan', '请先连接电脑，再查看拓展。'));
    return market;
  }

  let otaNote = '', otaDraftUrl = '';
  function draw() {
    const p = store.get(), { phase, computer } = link.state, up = phase === 'connected', top = body.scrollTop;
    const acct = ffa?.state?.session;
    const otaState = ota?.getState?.();
    const user = el('set', `${words(S.callMe, S.callMeHint)}<input class="text" maxlength="20" placeholder="伙伴" enterkeyhint="done" aria-label="${S.callMe}">`, 'label'), name = user.querySelector('input');
    name.value = p.user;
    name.addEventListener('change', () => apply({ user: name.value.trim() }));
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); });
    const font = el('set stack', `<b>${S.fontSize}</b><span class="slide"><input type="range" aria-label="${S.fontSize}" min="80" max="160" step="5" value="${Math.round(p.font * 100)}"><output></output></span>`), range = font.querySelector('input');
    const paint = () => { font.querySelector('output').textContent = `${range.value}%`; range.style.setProperty('--at', `${(range.value - 80) / .8}%`); };
    range.addEventListener('input', () => { paint(); apply({ font: range.value / 100 }); });
    paint();
    body.replaceChildren(
      sec(S.computer,
        ...(ffa ? [button('set', `${words(S.ffaAccount, acct ? esc(acct.hubUrl) : '')}<span class="to">${esc(acct ? acct.displayName : S.ffaSignedOut)}${icons.next}</span>`, () => open('connect'))] : []),
        button('set', `${words(up ? S.current : S.computer)}<span class="to">${esc(up ? computer.name : phase === 'connecting' ? S.connecting : S.connectComputer)}${icons.next}</span>`, () => open('connect')),
        // Coopanion turns computer use on only once its risks were read and accepted on that computer; until then the phone does not either
        ...(up && p.hasCua ? [toggle(S.cua, p.cua, p.cuaConfirmed ? S.cuaHint : S.cuaFirst, () => apply({ cua: !p.cua }), !p.cuaConfirmed)] : []),
        ...(up ? [flag(S.pauseCoo, 'paused', S.pauseHint)] : [])),
      sec('拓展 / World 市场与能力', marketPanel()),
      sec(S.behavior, pick(S.roam, S.roams, 'roam'), pick(S.wake, S.wakes, 'wake', S.wakeHints[p.wake]), user),
      sec(S.bubbles, font),
      sec(S.display, toggle(S.night, p.theme === 'dark', '', () => apply({ theme: p.theme === 'dark' ? 'light' : 'dark' })), flag(S.sound, 'sound'), flag(S.vibrate, 'vibrate', S.vibrateHint)),
      ...(can.notify ? [sec(S.away, flag(S.notify, 'notify', S.notifyHint), flag(S.floating, 'floating', S.floatingHint))] : []),
      ...(otaState?.enabled ? [(() => {
        const box = el('ffa-box');
        const urlIn = el('', `<input class="text" inputmode="url" autocapitalize="off" autocomplete="off" placeholder="${S.otaUrlHint}" aria-label="${S.otaTitle}">`).firstChild;
        urlIn.value = otaDraftUrl || otaState.baseUrl || '';
        urlIn.addEventListener('input', () => { otaDraftUrl = urlIn.value.trim(); });
        const row = el('ffa-row');
        const checkBtn = button('d-pill', otaState.busy ? S.otaChecking : S.otaCheck, async () => {
          const target = (urlIn.value || '').trim();
          if (!target) { otaNote = S.otaNeedUrl; draw(); return; }
          otaNote = '';
          try {
            const res = await ota.check(target);
            otaNote = res.updateAvailable ? S.otaFound(res.manifest.versionName, res.manifest.versionCode) : S.otaLatest;
          } catch (err) {
            otaNote = String(err?.message ?? err);
          }
          draw();
        });
        checkBtn.disabled = !!otaState.busy;
        row.append(checkBtn);
        if (otaState.updateAvailable && otaState.lastManifest) {
          const instBtn = button('d-pill primary', otaState.busy ? S.otaInstalling : S.otaInstall, async () => {
            try {
              const r = await ota.downloadAndInstall(otaState.lastManifest);
              otaNote = r?.needsPermission ? '请在系统设置中允许安装未知来源应用后重试' : '';
            } catch (err) {
              otaNote = String(err?.message ?? err);
            }
            draw();
          });
          instBtn.disabled = !!otaState.busy;
          row.append(instBtn);
        }
        const statusText = otaNote || (otaState.updateAvailable && otaState.lastManifest ? S.otaFound(otaState.lastManifest.versionName, otaState.lastManifest.versionCode) : otaState.lastError);
        const noteEl = el('scan', esc(statusText || ''));
        box.append(urlIn, row, ...(statusText ? [noteEl] : []));
        return sec(S.otaTitle, box);
      })()] : []),
      Object.assign(document.createElement('p'), { className: 'version', textContent: `CooLink ${version}${otaState?.currentVersionCode ? ` (${otaState.currentVersionCode})` : ''}` }),
    );
    body.scrollTop = top;
  }
  return { el: page, draw, top: () => body.scrollTo({ top: 0, behavior: 'smooth' }) };
}

export function createConnect({ icons, link, ffa, openExternal, pairWith, pairUri, back, scanned }) {
  const page = el('page connect', `<header class="p-head"><button class="p-back" type="button" aria-label="${S.settings}">${icons.back}</button><h2>${S.computer}</h2></header><div class="p-body scroll"></div>`);
  page.dataset.page = 'connect';
  const body = page.querySelector('.p-body');
  page.querySelector('.p-back').addEventListener('click', back);
  let found = [], run = 0, scanning = false;
  let loginMode = 'host', credMethod = 'password', ffaNote = '', busy = false;
  let draftHub = '', draftEmail = '', draftPublic = '';

  async function connectTarget(raw, noteEl) {
    const target = String(raw ?? '').trim();
    if (!target) return;
    const uri = parsePairUri(target);
    if (uri && pairUri) {
      await pairUri(uri);
      return;
    }
    const c = await link.look(target);
    if (!c) {
      if (noteEl) noteEl.textContent = S.unreachable(target);
      return;
    }
    if (link.paired && link.state.computer?.id === c.id) {
      await link.connect(c);
    } else {
      pairWith(c);
    }
  }

  function renderFfaSection() {
    if (!ffa) return null;
    const st = ffa.state;
    const hubVal = draftHub || st.hubUrl || DEFAULT_HUB_URL;
    const pubVal = draftPublic || st.publicEndpoint || '';
    const box = el('ffa-box');
    const statusNote = el('scan', esc(ffaNote));

    const runFfa = async (fn) => {
      if (busy) return;
      busy = true;
      ffaNote = '';
      draw();
      try {
        await fn();
      } catch (err) {
        ffaNote = String(err?.message ?? err);
      } finally {
        busy = false;
        draw();
      }
    };

    if (st.session) {
      const head = el('where', `<div><b>${esc(st.session.displayName)}</b><small>${esc(st.session.hubUrl)} · 有效至 ${esc(new Date(st.session.expiresAt).toLocaleString())}</small></div>`);
      head.append(button('d-pill', S.ffaSignOut, () => void runFfa(() => ffa.logout())));
      box.append(head);

      if (st.session.pairingUri) {
        const row = el('where', `<div><b>${S.ffaDelivered}</b><small>${esc(st.session.endpoints[0] || 'cortico-link+tls')}</small></div>`);
        row.append(button('d-pill primary', S.connect, () => void connectTarget(st.session.pairingUri, statusNote)));
        box.append(row);
      } else if (st.session.endpoints?.length) {
        for (const ep of st.session.endpoints) {
          const row = el('where', `<div><b>${S.ffaDelivered}</b><small>${esc(ep)}</small></div>`);
          row.append(button('d-pill primary', S.connect, () => void connectTarget(ep, statusNote)));
          box.append(row);
        }
      }
    } else {
      const seg = el('seg');
      for (const [id, label] of [['host', S.ffaModeHost], ['mobile', S.ffaModeMobile]]) {
        const b = button('', label, () => { ffa.cancelPending(); loginMode = id; ffaNote = ''; draw(); });
        b.setAttribute('aria-checked', String(loginMode === id));
        seg.append(b);
      }
      const hubInput = el('', `<input class="text" inputmode="url" autocapitalize="off" autocomplete="off" placeholder="${S.ffaHubHint}" aria-label="${S.ffaHubUrl}">`).firstChild;
      hubInput.value = hubVal;
      hubInput.addEventListener('input', () => { draftHub = hubInput.value.trim(); });
      box.append(seg, hubInput);

      if (loginMode === 'host') {
        if (st.pendingHost) {
          box.append(el('ffa-code', esc(S.ffaShortCode(st.pendingHost.shortCode))));
          const actions = el('ffa-row');
          actions.append(
            button('d-pill', S.ffaOpenAuth, () => openExternal?.(st.pendingHost.authorizationUrl)),
            button('d-pill primary', S.ffaCheckAuth, () => void runFfa(async () => {
              const r = await ffa.pollHostLogin();
              if (!r.ready) ffaNote = S.ffaPending;
              else draftPublic = r.state.publicEndpoint || draftPublic;
            })),
            button('d-pill', S.cancel, () => { ffa.cancelPending(); ffaNote = ''; draw(); }),
          );
          box.append(actions);
        } else {
          const startBtn = button('d-pill primary', S.ffaBeginHost, () => void runFfa(async () => {
            const p = await ffa.beginHostLogin({ hubUrl: hubInput.value.trim() || DEFAULT_HUB_URL });
            if (p?.authorizationUrl) openExternal?.(p.authorizationUrl);
          }));
          startBtn.disabled = busy;
          const startRow = el('ffa-row', '');
          startRow.append(startBtn);
          box.append(startRow);
        }
      } else if (st.pendingMobile?.step === 'hub_choice') {
        box.append(el('scan', S.ffaChooseAccount));
        for (const acc of st.pendingMobile.accounts) {
          const row = el('where', `<div><b>${esc(acc.nickname || acc.id)}</b><small>${esc(acc.id)}</small></div>`);
          row.append(button('d-pill primary', S.connect, () => void runFfa(() => ffa.chooseMobileAccount(acc.id))));
          box.append(row);
        }
      } else {
        const emailIn = el('', `<input class="text" type="email" autocapitalize="off" autocomplete="email" placeholder="${S.ffaEmailHint}" aria-label="${S.ffaEmailHint}">`).firstChild;
        emailIn.value = draftEmail || st.pendingMobile?.email || '';
        emailIn.addEventListener('input', () => { draftEmail = emailIn.value.trim(); });

        const mSeg = el('seg');
        for (const [id, label] of [['password', S.ffaPassMode], ['code', S.ffaCodeMode]]) {
          const b = button('', label, () => { credMethod = id; draw(); });
          b.setAttribute('aria-checked', String(credMethod === id));
          mSeg.append(b);
        }
        const secretIn = el('', `<input class="text" type="${credMethod === 'password' ? 'password' : 'text'}" autocapitalize="off" placeholder="${credMethod === 'password' ? S.ffaPassHint : S.ffaOtpHint}">`).firstChild;
        const actRow = el('ffa-row');
        if (credMethod === 'code') {
          const otpBtn = button('d-pill', S.ffaSendOtp, () => void runFfa(async () => {
            await ffa.startMobileLogin({ hubUrl: hubInput.value.trim() || DEFAULT_HUB_URL, email: emailIn.value.trim() });
            await ffa.sendMobileEmailCode(emailIn.value.trim());
            ffaNote = S.ffaOtpSent;
          }));
          otpBtn.disabled = busy;
          actRow.append(otpBtn);
        }
        const loginBtn = button('d-pill primary', S.ffaSignIn, () => void runFfa(async () => {
          const res = await ffa.authenticateMobile({
            hubUrl: hubInput.value.trim() || DEFAULT_HUB_URL,
            email: emailIn.value.trim(),
            method: credMethod,
            password: secretIn.value,
            code: secretIn.value,
          });
          if (res.ready) draftPublic = res.state.publicEndpoint || draftPublic;
        }));
        loginBtn.disabled = busy;
        actRow.append(loginBtn);
        box.append(emailIn, mSeg, secretIn, actRow);
      }
    }

    const pubForm = el('where', `<input class="text" inputmode="url" autocapitalize="off" autocomplete="off" placeholder="${S.ffaPublicHint}" aria-label="${S.ffaPublicPort}"><button class="d-pill primary" type="submit">${S.ffaConnectPublic}</button>`, 'form');
    const pubInput = pubForm.firstChild, pubBtn = pubForm.lastChild;
    pubInput.value = pubVal;
    pubInput.addEventListener('input', () => { draftPublic = pubInput.value.trim(); });
    pubForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = pubInput.value.trim();
      if (!v) return;
      pubBtn.disabled = true;
      try {
        await ffa.setConfig({ publicEndpoint: v });
        await connectTarget(v, statusNote);
      } catch (err) {
        statusNote.textContent = String(err?.message ?? err);
      } finally {
        pubBtn.disabled = false;
      }
    });
    box.append(pubForm, statusNote);
    return sec(S.ffaTitle, box);
  }

  function draw() {
    const { phase, computer } = link.state;
    body.replaceChildren();
    if (computer) {
      const c = el('where', `<div><b>${esc(computer.name)}</b><small>${esc(computer.address)}${phase === 'connected' ? '' : ` · ${phase === 'connecting' ? S.connecting : S.offline}`}</small></div>`);
      c.append(button(`d-pill ${phase === 'offline' ? 'primary' : ''}`, phase === 'offline' ? S.connect : S.disconnect, () => { if (phase === 'offline') void link.connect(computer); else void link.disconnect(); }));
      body.append(sec(phase === 'offline' ? S.lastOne : S.current, c));
    }
    const ffaSec = renderFfaSection();
    if (ffaSec) body.append(ffaSec);

    const rows = found.filter((x) => x.id !== computer?.id).map((f) => { const r = el('where', `<div><b>${esc(f.name)}</b><small>${esc(f.address)}</small></div>`); r.append(button('d-pill', S.connect, () => pairWith(f))); return r; });
    if (scanning) rows.push(el('scan', `<span class="spin"></span>${S.scanning}`));
    const form = el('where', `<input class="text" inputmode="url" autocapitalize="off" autocomplete="off" placeholder="${S.addressHint}" aria-label="${S.address}"><button class="d-pill" type="submit">${S.connect}</button>`, 'form');
    const note = el('scan');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = form.firstChild.value.trim();
      if (!v) return;
      form.lastChild.disabled = true;
      await connectTarget(v, note);
      form.lastChild.disabled = false;
    });
    body.append(...(link.canScan ? [sec(S.found, ...rows)] : []), sec(S.byAddress, form, note, ...(scanned ? [button('d-pill', S.scan, scanned)] : [])));
  }
  return {
    el: page, draw,
    async shown() { const mine = ++run; found = []; scanning = link.canScan; draw(); if (link.canScan) await link.scan((c) => { if (mine === run) { found.push(c); draw(); } }); if (mine === run) { scanning = false; draw(); } },
  };
}