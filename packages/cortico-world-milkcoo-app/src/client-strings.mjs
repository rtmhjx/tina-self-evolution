// Package labels stay aligned with the two Android builds. The mobile app
// selects its language separately from the desktop WebUI.
const strings = {
  zh: [
    '下载安卓 APK', '未载入安卓模板。已安装的客户端可以手动直连。',
    '在 Coo 的设备菜单选择「添加设备 → 手动直连」，填写手机可访问的地址和当前实例的接入密钥，选择「保存并切换」。',
    '旧版预设了统计服务地址，仅上报首回执。v88 是独立应用，请重新连接。',
    '启用后生成接入密钥。修改地址、端口或安装模板后请重启 World。',
  ],
  'zh-Hant': [
    '下載 Android APK', '未載入 Android 範本。已安裝的用戶端可以手動直連。',
    '在 Coo 的裝置選單選擇「新增裝置 → 手動直連」，填寫手機可用的位址和目前實例的金鑰，再選擇「儲存並切換」。',
    '舊版預設了統計服務位址，僅回報初次回執。v88 是獨立應用程式，請重新連線。',
    '啟用後產生金鑰。修改位址、連接埠或範本後請重新啟動 World。',
  ],
  en: [
    'Download Android APK', 'No Android template is loaded. An installed app can still connect directly.',
    'In the Coo device menu, choose Add device → Manual connection. Enter the address reachable from your phone and this instance’s access key, then save and switch.',
    'The legacy app includes a telemetry address and sends only the initial receipt. Connect again in the separate v88 app.',
    'Enabling the World creates its access key. Restart the World after changing the address, port or template.',
  ],
  ja: [
    'Android APK をダウンロード', 'Android テンプレートは未設定です。インストール済みのアプリから手動で接続できます。',
    'Coo の端末メニューで「端末を追加 → 手動接続」を選び、スマートフォンから接続できるアドレスとこのインスタンスのアクセスキーを入力し、保存して切り替えます。',
    '旧版には統計用アドレスが設定され、最初の応答だけを送信します。別アプリの v88 で再接続してください。',
    '有効にするとアクセスキーが生成されます。アドレス、ポート、テンプレートの変更後は World を再起動してください。',
  ],
  ko: [
    'Android APK 다운로드', 'Android 템플릿이 없습니다. 설치된 앱에서 직접 연결할 수 있습니다.',
    'Coo 기기 메뉴에서 기기 추가 → 직접 연결을 선택하세요. 휴대전화에서 접근할 수 있는 주소와 이 인스턴스의 접근 키를 입력한 후 저장하고 전환하세요.',
    '이전 앱은 통계 서버 주소를 포함하며 최초 응답만 전송합니다. 별도 앱인 v88에서 다시 연결하세요.',
    '활성화하면 접근 키가 생성됩니다. 주소, 포트 또는 템플릿을 변경한 후 World를 다시 시작하세요.',
  ],
  fr: [
    'Télécharger l’APK Android', 'Aucun modèle Android chargé. Une application déjà installée peut se connecter directement.',
    'Dans le menu des appareils de Coo, choisissez Ajouter un appareil → Connexion manuelle. Saisissez l’adresse accessible depuis le téléphone et la clé de cette instance, puis enregistrez et basculez.',
    'L’ancienne application contient une adresse de télémétrie et envoie uniquement le premier accusé de réception. Reconnectez-vous dans l’application v88 distincte.',
    'L’activation crée une clé d’accès. Redémarrez le World après toute modification de l’adresse, du port ou du modèle.',
  ],
  de: [
    'Android-APK herunterladen', 'Keine Android-Vorlage geladen. Eine installierte App kann sich direkt verbinden.',
    'Wähle im Coo-Gerätemenü Gerät hinzufügen → Manuell verbinden. Gib die vom Telefon erreichbare Adresse und den Zugriffsschlüssel dieser Instanz ein. Speichere und wechsle dann das Gerät.',
    'Die ältere App enthält eine Telemetrieadresse und sendet nur die erste Bestätigung. Verbinde die eigenständige App v88 erneut.',
    'Beim Aktivieren wird ein Zugriffsschlüssel erstellt. Starte die World nach Änderungen an Adresse, Port oder Vorlage neu.',
  ],
  'es-419': [
    'Descargar APK de Android', 'No hay plantilla de Android. La aplicación instalada permite la conexión directa.',
    'En el menú de dispositivos de Coo, elige Agregar dispositivo → Conexión manual. Ingresa la dirección accesible desde el teléfono y la clave de esta instancia. Guarda y cambia de dispositivo.',
    'La aplicación anterior incluye una dirección de telemetría y solo envía el primer acuse de recibo. Vuelve a conectarte en la aplicación independiente v88.',
    'Al activar se crea una clave de acceso. Reinicia el World si cambias la dirección, el puerto o la plantilla.',
  ],
  'pt-BR': [
    'Baixar APK do Android', 'Nenhum modelo Android carregado. O aplicativo instalado permite conexão direta.',
    'No menu de dispositivos do Coo, escolha Adicionar dispositivo → Conexão manual. Informe o endereço acessível pelo celular e a chave desta instância. Salve e troque de dispositivo.',
    'O aplicativo antigo inclui um endereço de telemetria e envia apenas a confirmação inicial. Reconecte-se no aplicativo separado v88.',
    'A ativação cria uma chave de acesso. Reinicie o World após alterar o endereço, a porta ou o modelo.',
  ],
  it: [
    'Scarica APK Android', 'Nessun modello Android caricato. Puoi collegarti direttamente con un’app già installata.',
    'Nel menu dei dispositivi di Coo scegli Aggiungi dispositivo → Connessione manuale. Inserisci l’indirizzo accessibile dal telefono e la chiave di questa istanza. Salva e cambia dispositivo.',
    'La vecchia app include un indirizzo per la telemetria e invia solo la prima conferma. Riconnettiti nell’app v88 separata.',
    'L’attivazione crea una chiave di accesso. Riavvia il World dopo aver modificato indirizzo, porta o modello.',
  ],
  ru: [
    'Скачать APK для Android', 'Шаблон Android не загружен. Установленное приложение можно подключить вручную.',
    'В меню устройств Coo выберите «Добавить устройство → Подключить вручную». Укажите доступный с телефона адрес и ключ доступа этого экземпляра. Сохраните и переключитесь.',
    'Старое приложение содержит адрес телеметрии и отправляет только первое подтверждение. Подключите отдельное приложение v88 заново.',
    'При включении создаётся ключ доступа. Перезапустите World после изменения адреса, порта или шаблона.',
  ],
};

export function clientText(language = 'zh') {
  const first = String(language).split(/[,;]/)[0].trim().toLowerCase();
  const key = /^zh-(?:hant|tw|hk|mo)/.test(first) ? 'zh-Hant'
    : Object.keys(strings).find(code => code.toLowerCase().split('-')[0] === first.split('-')[0]);
  const [download, missing, manual, legacy, config] = strings[key ?? 'zh'];
  return { download, missing, manual, legacy, config };
}
