import type { Language } from 'cortico/core/language.ts';
import type { ConfigGroup } from 'cortico/core/types.ts';

interface Labels { notes: string; canvas: string; mode: string; hint: string }

const labels: Record<Language, Labels> = {
  zh: {
    notes: '启用本地笔记和任务账本（需要 Git）',
    canvas: '允许 Coo 编辑 SELF.md 并将内容发送给模型',
    mode: '工具使用建议',
    hint: 'shadow 在本机记录工具结果。active 还会把建议和所选笔记的版本号发给模型。off 关闭复盘。重启后生效。',
  },
  'zh-Hant': {
    notes: '啟用本機筆記和工作帳本（需要 Git）',
    canvas: '允許 Coo 編輯 SELF.md 並將內容傳給模型',
    mode: '工具使用建議',
    hint: 'shadow 在本機記錄工具結果。active 也會將建議及所選筆記的版本號傳給模型。off 關閉回顧。重新啟動後生效。',
  },
  en: {
    notes: 'Enable local notes and the task ledger (requires Git)',
    canvas: 'Allow Coo to edit SELF.md and send its contents to the model',
    mode: 'Tool guidance',
    hint: 'shadow records tool outcomes locally. active also sends guidance and selected note references to the model. off disables review. Restart to apply.',
  },
  ja: {
    notes: 'ローカルのメモとタスク台帳を有効にする（Git が必要）',
    canvas: 'Coo による SELF.md の編集とモデルへの内容の送信を許可する',
    mode: 'ツールの使い方の提案',
    hint: 'shadow はツールの結果を端末に記録します。active はヒントと選択したメモの参照情報もモデルに送ります。off は記録を停止します。再起動後に反映されます。',
  },
  ko: {
    notes: '로컬 메모와 작업 기록 사용(Git 필요)',
    canvas: 'Coo가 SELF.md를 편집하고 내용을 모델에 전송하도록 허용',
    mode: '도구 사용 제안',
    hint: 'shadow는 도구 결과를 로컬에 기록합니다. active는 도움말과 선택한 노트의 참조 정보도 모델에 보냅니다. off는 검토를 끕니다. 다시 시작하면 적용됩니다.',
  },
  fr: {
    notes: 'Activer les notes locales et le journal des tâches (Git requis)',
    canvas: 'Autoriser Coo à modifier SELF.md et à envoyer son contenu au modèle',
    mode: 'Conseils sur les outils',
    hint: 'shadow enregistre les résultats des outils en local. active transmet aussi au modèle des conseils et les références des notes choisies. off désactive le suivi. Redémarrez pour appliquer.',
  },
  de: {
    notes: 'Lokale Notizen und Aufgabenprotokoll aktivieren (Git erforderlich)',
    canvas: 'Coo darf SELF.md bearbeiten und den Inhalt an das Modell senden',
    mode: 'Hinweise zur Werkzeugnutzung',
    hint: 'shadow speichert Werkzeugergebnisse lokal. active sendet auch Hinweise und Verweise auf ausgewählte Notizen an das Modell. off schaltet die Auswertung aus. Gilt nach dem Neustart.',
  },
  'es-419': {
    notes: 'Activar notas locales y registro de tareas (requiere Git)',
    canvas: 'Permitir que Coo edite SELF.md y envíe su contenido al modelo',
    mode: 'Sugerencias sobre herramientas',
    hint: 'shadow guarda los resultados de las herramientas en el equipo. active también envía sugerencias y referencias de notas al modelo. off desactiva la revisión. Reinicia para aplicar los cambios.',
  },
  'pt-BR': {
    notes: 'Ativar notas locais e registro de tarefas (requer Git)',
    canvas: 'Permitir que Coo edite SELF.md e envie o conteúdo ao modelo',
    mode: 'Sugestões sobre ferramentas',
    hint: 'shadow registra os resultados das ferramentas localmente. active também envia dicas e referências das notas escolhidas ao modelo. off desativa a revisão. Reinicie para aplicar.',
  },
  it: {
    notes: 'Attiva le note locali e il registro delle attività (richiede Git)',
    canvas: 'Consenti a Coo di modificare SELF.md e inviarne il contenuto al modello',
    mode: 'Suggerimenti sugli strumenti',
    hint: 'shadow registra i risultati degli strumenti in locale. active invia al modello anche suggerimenti e riferimenti alle note scelte. off disattiva la registrazione. Riavvia per applicare.',
  },
  ru: {
    notes: 'Включить локальные заметки и журнал задач (требуется Git)',
    canvas: 'Разрешить Coo изменять SELF.md и отправлять содержимое модели',
    mode: 'Подсказки по инструментам',
    hint: 'shadow записывает результаты инструментов локально. active также передаёт модели советы и ссылки на выбранные заметки. off отключает анализ. Изменения вступят в силу после перезапуска.',
  },
};

export function tinaConfigGroup(language: Language): ConfigGroup {
  const t = labels[language];
  return {
    id: 'tina', owner: 'persona',
    schema: {
      type: 'object', title: 'Tina', description: t.hint,
      properties: {
        'selfMem.enabled': { type: 'boolean', title: t.notes, default: true, 'x-hot': false },
        'selfMem.allowSelfPatch': {
          type: 'boolean', title: t.canvas, default: false, 'x-hot': false, 'x-warning': true,
        },
        'selfEvo.mode': {
          type: 'string', title: t.mode, default: 'shadow', enum: ['off', 'shadow', 'active'], 'x-hot': false,
        },
      },
    },
  };
}
