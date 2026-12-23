// SPDX-License-Identifier: AGPL-3.0-only
// Tina, 2026-12-24. Only Starpost's official host installs and launches mini apps.
import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';

interface Snapshot {
  payload: string;
  signature: string;
}
declare const __STARPOST_CATALOG__: Snapshot;
declare const __STARPOST_SPKI__: string;

type Labels = [open: string, home: string, hint: string, verified: string, unavailable: string];
const messages: Record<WebUiPanelContext['language'], Labels> = {
  zh: ['打开星邮网页版', '星邮官网', '登录后选择右上角「游戏和小程序」，再选择应用并下载或更新。', '内置目录已验签', '未能验证内置目录，请在星邮官网查看。'],
  'zh-Hant': ['開啟星郵網頁版', '星郵官網', '登入後選擇右上角「游戏和小程序」，再選擇應用程式並下載或更新。', '內建目錄簽章已驗證', '無法驗證內建目錄，請前往星郵官網查看。'],
  en: ['Open Starpost Web', 'Starpost website', 'Sign in, select “游戏和小程序” (Games and mini apps) at the top right, then choose an app to download or update.', 'Bundled catalog signature verified', 'Could not verify the bundled catalog. Check the Starpost website.'],
  ja: ['星郵のウェブ版を開く', '星郵公式サイト', 'ログイン後、右上の「游戏和小程序」でアプリを選び、ダウンロードまたは更新してください。', '同梱カタログの署名を確認済み', '同梱カタログを確認できません。星郵公式サイトをご覧ください。'],
  ko: ['스타포스트 웹 열기', '스타포스트 공식 사이트', '로그인한 후 오른쪽 위의 “游戏和小程序”에서 앱을 선택하고 다운로드하거나 업데이트하세요.', '내장 목록 서명 확인 완료', '내장 목록을 확인할 수 없습니다. 공식 사이트에서 확인하세요.'],
  fr: ['Ouvrir Starpost Web', 'Site de Starpost', 'Connectez-vous, puis sélectionnez « 游戏和小程序 » en haut à droite. Choisissez une application à télécharger ou à mettre à jour.', 'Signature du catalogue intégré vérifiée', 'Impossible de vérifier le catalogue intégré. Consultez le site de Starpost.'],
  de: ['Starpost im Web öffnen', 'Starpost-Website', 'Nach der Anmeldung oben rechts „游戏和小程序“ öffnen und eine App zum Herunterladen oder Aktualisieren auswählen.', 'Signatur des mitgelieferten Katalogs geprüft', 'Katalog konnte nicht geprüft werden. Bitte die Starpost-Website aufrufen.'],
  'es-419': ['Abrir Starpost en la web', 'Sitio de Starpost', 'Inicia sesión y elige «游戏和小程序» en la esquina superior derecha. Selecciona una aplicación para descargarla o actualizarla.', 'Firma del catálogo incluido verificada', 'No se pudo verificar el catálogo incluido. Consulta el sitio de Starpost.'],
  'pt-BR': ['Abrir Starpost na web', 'Site do Starpost', 'Entre na conta e selecione “游戏和小程序” no canto superior direito. Escolha um aplicativo para baixar ou atualizar.', 'Assinatura do catálogo incluído verificada', 'Não foi possível verificar o catálogo incluído. Consulte o site do Starpost.'],
  it: ['Apri Starpost sul web', 'Sito di Starpost', 'Accedi e seleziona «游戏和小程序» in alto a destra. Scegli una mini app da scaricare o aggiornare.', 'Firma del catalogo incluso verificata', 'Impossibile verificare il catalogo incluso. Consulta il sito di Starpost.'],
  ru: ['Открыть веб-версию Starpost', 'Сайт Starpost', 'Войдите в аккаунт и выберите «游戏和小程序» справа вверху. Выберите приложение для скачивания или обновления.', 'Подпись встроенного каталога проверена', 'Не удалось проверить встроенный каталог. Перейдите на сайт Starpost.'],
};

const decode = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));

/** The build checks the SPKI fingerprint. Recheck the signed UTF-8 bytes locally before displaying names. */
export async function verifyEmbeddedCatalog(catalog: Snapshot, spki: string) {
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('spki', decode(spki), algorithm, false, ['verify']);
  const valid = await crypto.subtle.verify(algorithm, key, decode(catalog.signature), new TextEncoder().encode(catalog.payload));
  if (!valid) throw new Error('Invalid Starpost signature');
  const doc = JSON.parse(catalog.payload) as {
    channel: string, format: number, serial: number,
    services: { name: string, version: string, platforms: string[] }[]
  };
  if (doc.format !== 2 || doc.channel !== 'starpost-stable') throw new Error('Unknown Starpost catalog');
  return {
    serial: doc.serial,
    names: doc.services.filter(item => item.platforms.includes('web')).map(item => item.name + ' ' + item.version),
  };
}

export function miniApps(ctx: WebUiPanelContext) {
  const { ui, signal } = ctx;
  const [open, home, hint, verified, unavailable] = messages[ctx.language] ?? messages.zh;
  const link = (label: string, href: string) => {
    const a = ui.h('a', null, label);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  };
  const version = '1.19.0';
  const launch = link(open, 'https://www.starpost.com.cn/app/social');
  const official = link(home, 'https://www.starpost.com.cn/');
  const apk = link('Android ' + version + ' APK', 'https://8.137.59.209/downloads/ffa/apps/starpost/android/' + version + '/starpost-android.apk');
  apk.download = 'starpost-android.apk';
  const guide = ui.h('div', 'sp-miniapps');
  const status = ui.h('div', 'sp-catalog');
  status.setAttribute('role', 'status');
  guide.append(ui.h('div', null, hint), status);
  void verifyEmbeddedCatalog(__STARPOST_CATALOG__, __STARPOST_SPKI__).then(({ serial, names }) => {
    if (!signal.aborted) status.textContent = [verified + ' #' + serial, ...names].join(' · ');
  }).catch(() => {
    if (!signal.aborted) status.textContent = unavailable;
  });
  return [launch, official, apk, guide];
}
