const messages = {
  "zh": {
    "description": "对提示或工具做删减试验，配对比较离线记录。",
    "budget": "单次回放案例上限",
    "budgetInfo": "留空时此工具不另设案例上限。"
  },
  "en": {
    "description": "Test prompt or tool removal and compare paired offline records.",
    "budget": "Case limit per replay",
    "budgetInfo": "Leave blank for no additional limit in this tool."
  },
  "zh-Hant": {
    "description": "測試刪減提示或工具，配對比較離線紀錄。",
    "budget": "每次回放的案例上限",
    "budgetInfo": "留空時此工具不另設案例上限。"
  },
  "ja": {
    "description": "プロンプトやツールの削除を試し、対応する記録をオフラインで比較します。",
    "budget": "再生ごとのケース数の上限",
    "budgetInfo": "空欄の場合、このツールでは件数を制限しません。"
  },
  "ko": {
    "description": "프롬프트나 도구 삭제를 시험하고 짝을 이룬 오프라인 기록을 비교합니다.",
    "budget": "재생당 최대 사례 수",
    "budgetInfo": "비워 두면 이 도구에서 추가로 제한하지 않습니다."
  },
  "ru": {
    "description": "Проверка удаления подсказки или инструмента и попарное сравнение локальных записей.",
    "budget": "Лимит примеров на одно воспроизведение",
    "budgetInfo": "Оставьте поле пустым, чтобы не вводить дополнительное ограничение."
  },
  "es-419": {
    "description": "Prueba quitar instrucciones o herramientas y compara registros sin conexión por pares.",
    "budget": "Límite de casos por reproducción",
    "budgetInfo": "Deja este campo vacío para no agregar un límite."
  },
  "pt-BR": {
    "description": "Teste a remoção de instruções ou ferramentas e compare pares de registros offline.",
    "budget": "Limite de casos por reprodução",
    "budgetInfo": "Deixe em branco para não adicionar um limite nesta ferramenta."
  },
  "it": {
    "description": "Prova a rimuovere istruzioni o strumenti e confronta coppie di dati offline.",
    "budget": "Limite di casi per riproduzione",
    "budgetInfo": "Lascia vuoto per non aggiungere un limite in questo strumento."
  },
  "de": {
    "description": "Entfernen von Anweisungen oder Werkzeugen testen und Datensätze offline paarweise vergleichen.",
    "budget": "Fallgrenze pro Wiedergabe",
    "budgetInfo": "Leer lassen, um keine zusätzliche Grenze zu setzen."
  },
  "fr": {
    "description": "Testez le retrait de consignes ou d’outils et comparez les relevés hors ligne par paires.",
    "budget": "Nombre maximal de cas par relecture",
    "budgetInfo": "Laissez ce champ vide pour ne pas ajouter de limite."
  }
};

export function uiStrings(language) {
  return Object.hasOwn(messages, language) ? messages[language] : messages.en;
}
