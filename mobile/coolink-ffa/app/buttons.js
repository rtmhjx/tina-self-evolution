/**
 * Over another app a tap shows CooDock's two phone actions. Holding Coo
 * still opens all CooLink tools. At home a hold shows the switches only.
 */
import { T as S } from './text.js';

const GAP = 9;

export function createButtons({ left, right, glow, stage, sfx, icons, store, change, floating, input, openApp, putAway }) {
  let out = false, openedAt = 0, hideTimer;

  function fill(box, list) {
    if (!list.length) { box.replaceChildren(); box.hidden = true; return; }
    box.replaceChildren(...list.map(([icon, label, cls, go], i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = `tool ${cls} ${out ? '' : 'pop'}`; b.style.setProperty('--i', i);
      b.setAttribute('aria-label', label); b.innerHTML = `<span class="ic">${icon}</span>`;
      b.addEventListener('click', () => { sfx.play('tick', 'ui'); go(); });
      return b;
    }));
    box.classList.remove('away'); box.hidden = false;
  }
  function open(quick = false) {
    openedAt = performance.now();
    const p = store.get(), roams = ['off', 'calm', 'free'], over = floating();
    const turn = (patch) => () => { change(patch); open(); };
    const run = [p.paused ? icons.play : icons.pause, p.paused ? S.resume : S.pause, `run ${p.paused ? 'paused' : ''}`, turn({ paused: !p.paused })];
    const roam = [icons[`roam_${p.roam}`], `${S.roam}：${S.roams[p.roam]}`, p.roam === 'off' ? 'off' : '', turn({ roam: roams[(roams.indexOf(p.roam) + 1) % 3] })];
    const sound = [p.sound ? icons.sound : icons.soundOff, S.sound, p.sound ? '' : 'off', turn({ sound: !p.sound })];
    const theme = [p.theme === 'dark' ? icons.moon : icons.sun, S.night, '', turn({ theme: p.theme === 'dark' ? 'light' : 'dark' })];
    if (over) {
      const actions = [[icons.chat, S.textInput, '', () => input('text')], [icons.mic, S.voiceInput, '', () => input('voice')]];
      if (!quick) actions.push([icons.expand, S.openApp, '', openApp]);
      fill(right, actions);
      fill(left, quick ? [] : [[icons.eyeOff, S.hide, '', putAway], run, roam, sound]);
    } else {
      fill(right, [roam, theme, sound]);
      fill(left, [run]);
    }
    clearTimeout(hideTimer);
    if (over) hideTimer = setTimeout(close, 4000);
    out = true;
    glow.classList.add('on');
  }
  function close() {
    if (!out) return;
    clearTimeout(hideTimer);
    out = false;
    glow.classList.remove('on');
    for (const box of [left, right]) { box.classList.add('away'); setTimeout(() => { if (!out) box.hidden = true; }, 150); }
  }
  /** Beside the body, between `top` and the floor. At an edge of the screen both sides stand on the other one. */
  function place(floorY, top) {
    const l = stage.layout;
    if (!l || (left.hidden && right.hidden)) return;
    const compact = floating() && floorY - top < (left.hidden ? 110 : 224);
    for (const box of [left, right]) box.classList.toggle('compact', compact);
    const wl = left.offsetWidth, wr = right.offsetWidth, a = l.x - l.side.reachLeft - GAP, b = l.x + l.side.reachRight + GAP;
    let xr = b, xl = a - wl;
    if (b + wr > innerWidth - 6) { xr = a - wr; xl = xr - GAP - wl; } else if (xl < 6) xl = b + wr + GAP;
    const mid = l.box.y + l.box.h / 2;
    for (const [box, x] of [[left, xl], [right, xr]]) {
      const clamped = floating() ? Math.max(4, Math.min(innerWidth - box.offsetWidth - 4, x)) : x;
      box.style.left = `${clamped.toFixed(1)}px`;
      box.style.top = `${Math.max(top, Math.min(floorY - box.offsetHeight - 5, mid - box.offsetHeight / 2)).toFixed(1)}px`;
    }
    glow.style.transform = `translate(${l.x.toFixed(1)}px, ${mid.toFixed(1)}px)`;
  }
  return { open, close, place, get out() { return out; }, get openedAt() { return openedAt; } };
}
