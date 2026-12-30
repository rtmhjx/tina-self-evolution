const prompts = {
  "zh": "派单回报的适用范围与回执含义。",
  "zh-Hant": "派單回報的適用範圍與回執含義。",
  "en": "Scope of peer reports and the meaning of their receipts.",
  "ja": "タスクの報告範囲と受領結果の意味。",
  "ko": "할당된 작업의 보고 범위와 수신 확인의 의미입니다.",
  "fr": "Portée des rapports de mission et signification des accusés de réception.",
  "de": "Geltungsbereich der Auftragsberichte und Bedeutung der Empfangsbestätigungen.",
  "es-419": "Alcance de los informes de tareas y significado de los acuses de recibo.",
  "pt-BR": "Escopo dos relatórios de tarefas e significado das confirmações de recebimento.",
  "it": "Ambito dei rapporti sulle attività e significato delle conferme di ricezione.",
  "ru": "Область применения отчётов о заданиях и значение подтверждений получения.",
};

export const promptStrings = language => Object.hasOwn(prompts, language) ? prompts[language] : prompts.en;
