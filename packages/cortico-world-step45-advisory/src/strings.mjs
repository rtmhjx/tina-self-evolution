const messages = {
  "zh": "离线查看失败归因和同流观察窗。",
  "en": "Inspect failure patterns and same-stream windows offline.",
  "zh-Hant": "離線查看失敗原因和同一事件流的觀察區間。",
  "ja": "失敗の傾向と同じストリームの観測期間をオフラインで確認します。",
  "ko": "실패 원인과 같은 스트림의 관찰 기간을 오프라인으로 확인합니다.",
  "ru": "Проверка причин сбоев и периодов наблюдения в одном потоке офлайн.",
  "es-419": "Consulta sin conexión los fallos y períodos de observación de un mismo flujo.",
  "pt-BR": "Confira falhas e períodos de observação no mesmo fluxo sem conexão.",
  "it": "Esamina offline gli errori e i periodi di osservazione dello stesso flusso.",
  "de": "Fehler und Beobachtungszeiträume desselben Ereignisstroms offline prüfen.",
  "fr": "Consultez hors ligne les erreurs et les périodes d’observation d’un même flux."
};

export function uiStrings(language) {
  return Object.hasOwn(messages, language) ? messages[language] : messages.en;
}
