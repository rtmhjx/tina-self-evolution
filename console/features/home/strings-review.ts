import { LANGUAGE, type Language } from '../../base/language.ts';

type State = readonly [summary: string, detail: string];
interface Labels {
  notesOn: string;
  notesOff: string;
  off: State;
  shadow: State;
  active: State;
  observed: string;
  errors: string;
}

const labels: Record<Language, Labels> = {
  zh: {
    notesOn: '本地笔记已启用', notesOff: '本地笔记未启用',
    off: ['工具复盘已关闭', '复盘已停止记录。本地笔记需要 Git。'],
    shadow: ['工具复盘仅记录', '复盘结果保存在本机。模型收不到复盘提示。'],
    active: ['工具复盘可提示', '模型可能收到工具建议和选定笔记的版本号。'],
    observed: '本次运行观察到的工具回执', errors: '复盘异常',
  },
  'zh-Hant': {
    notesOn: '本機筆記已啟用', notesOff: '本機筆記未啟用',
    off: ['工具回顧已關閉', '回顧已停止記錄。本機筆記需要 Git。'],
    shadow: ['工具回顧僅記錄', '回顧結果保存在本機。模型不會收到回顧提示。'],
    active: ['工具回顧可提示', '模型可能收到工具建議和所選筆記的版本號。'],
    observed: '本次執行觀察到的工具回傳結果', errors: '回顧異常',
  },
  en: {
    notesOn: 'Local notes on', notesOff: 'Local notes off',
    off: ['Tool review off', 'Review has stopped recording. Local notes require Git.'],
    shadow: ['Local review only', 'Review records tool results locally and sends no hints to the model.'],
    active: ['Review hints on', 'The model may receive guidance and version references to selected notes.'],
    observed: 'Tool results observed since startup', errors: 'Review errors',
  },
  ja: {
    notesOn: 'ローカルノート有効', notesOff: 'ローカルノート無効',
    off: ['ツールの振り返り無効', '記録は停止中です。ローカルノートには Git が必要です。'],
    shadow: ['振り返りは記録のみ', 'ツールの結果をローカルに記録します。モデルにヒントは送りません。'],
    active: ['振り返りのヒント有効', 'ツールの助言や選択したノートの版番号がモデルに送られることがあります。'],
    observed: '起動後に確認したツールの結果', errors: '振り返りのエラー',
  },
  ko: {
    notesOn: '로컬 노트 켜짐', notesOff: '로컬 노트 꺼짐',
    off: ['도구 검토 꺼짐', '검토 기록이 중지되었습니다. 로컬 노트에는 Git이 필요합니다.'],
    shadow: ['도구 검토 기록만', '도구 결과를 로컬에 기록합니다. 모델에 힌트를 보내지 않습니다.'],
    active: ['검토 힌트 켜짐', '모델에 도구 사용 제안과 선택한 노트의 버전 번호를 보낼 수 있습니다.'],
    observed: '시작 후 확인한 도구 결과', errors: '검토 오류',
  },
  fr: {
    notesOn: 'Notes locales activées', notesOff: 'Notes locales désactivées',
    off: ['Suivi désactivé', 'Le suivi est arrêté. Les notes locales nécessitent Git.'],
    shadow: ['Suivi local seul', 'Les résultats des outils restent dans le suivi local. Le modèle ne reçoit aucun conseil.'],
    active: ['Conseils activés', 'Le modèle peut recevoir des conseils et la version des notes sélectionnées.'],
    observed: 'Résultats observés depuis le démarrage', errors: 'Erreurs de suivi',
  },
  de: {
    notesOn: 'Lokale Notizen aktiv', notesOff: 'Lokale Notizen aus',
    off: ['Auswertung aus', 'Die Aufzeichnung ist gestoppt. Lokale Notizen erfordern Git.'],
    shadow: ['Nur lokale Auswertung', 'Die Auswertung erfasst Ergebnisse lokal. Das Modell erhält keine Hinweise.'],
    active: ['Hinweise aktiv', 'Das Modell kann Werkzeugtipps und Versionsangaben zu ausgewählten Notizen erhalten.'],
    observed: 'Beobachtete Werkzeugergebnisse seit dem Start', errors: 'Auswertungsfehler',
  },
  'es-419': {
    notesOn: 'Notas locales activadas', notesOff: 'Notas locales desactivadas',
    off: ['Revisión desactivada', 'Se detuvo el registro. Las notas locales requieren Git.'],
    shadow: ['Solo registro local', 'La revisión registra los resultados localmente y no envía sugerencias al modelo.'],
    active: ['Sugerencias activas', 'El modelo puede recibir sugerencias y referencias de versión de las notas elegidas.'],
    observed: 'Resultados observados desde el inicio', errors: 'Errores de revisión',
  },
  'pt-BR': {
    notesOn: 'Notas locais ativadas', notesOff: 'Notas locais desativadas',
    off: ['Revisão desativada', 'O registro parou. As notas locais exigem Git.'],
    shadow: ['Apenas registro local', 'A revisão registra os resultados localmente e não envia dicas ao modelo.'],
    active: ['Dicas ativadas', 'O modelo pode receber dicas e referências às versões das notas selecionadas.'],
    observed: 'Resultados observados desde o início', errors: 'Erros de revisão',
  },
  it: {
    notesOn: 'Note locali attive', notesOff: 'Note locali disattivate',
    off: ['Revisione disattivata', 'La registrazione è ferma. Le note locali richiedono Git.'],
    shadow: ['Solo registro locale', 'La revisione registra i risultati in locale senza inviare consigli al modello.'],
    active: ['Consigli attivi', 'Il modello può ricevere consigli e riferimenti alle versioni delle note scelte.'],
    observed: 'Risultati osservati dall’avvio', errors: 'Errori di revisione',
  },
  ru: {
    notesOn: 'Локальные заметки включены', notesOff: 'Локальные заметки отключены',
    off: ['Анализ отключён', 'Запись остановлена. Для локальных заметок нужен Git.'],
    shadow: ['Только локальная запись', 'Результаты работы инструментов записываются локально. Модель не получает подсказок.'],
    active: ['Подсказки включены', 'Модель может получать советы и номера версий выбранных заметок.'],
    observed: 'Результаты инструментов с момента запуска', errors: 'Ошибки анализа',
  },
};

export const reviewLabels = labels[LANGUAGE];
