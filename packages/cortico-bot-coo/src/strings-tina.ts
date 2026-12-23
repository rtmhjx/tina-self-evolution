import type { Language } from 'cortico/core/language.ts';
import type { ConfigGroup } from 'cortico/core/types.ts';

interface Labels { notes: string; canvas: string; mode: string; hint: string }

const labels: Record<Language, Labels> = {
  zh: {
    notes: '启用本地笔记和任务账本（需要 Git）',
    canvas: '允许 Coo 编辑 SELF.md 并将内容发送给模型',
    mode: '工具使用建议',
    hint: 'shadow 仅在本机统计。active 还会向模型提供建议。off 关闭此功能。重启后生效。',
  },
  'zh-Hant': {
    notes: '啟用本機筆記和工作帳本（需要 Git）',
    canvas: '允許 Coo 編輯 SELF.md 並將內容傳給模型',
    mode: '工具使用建議',
    hint: 'shadow 僅在本機統計。active 也會向模型提供建議。off 關閉此功能。重新啟動後生效。',
  },
  en: {
    notes: 'Enable local notes and the task ledger (requires Git)',
    canvas: 'Allow Coo to edit SELF.md and send its contents to the model',
    mode: 'Tool guidance',
    hint: 'shadow keeps local counts. active also sends suggestions to the model. off disables guidance. Restart to apply changes.',
  },
  ja: {
    notes: 'ローカルのメモとタスク台帳を有効にする（Git が必要）',
    canvas: 'Coo による SELF.md の編集とモデルへの内容の送信を許可する',
    mode: 'ツールの使い方の提案',
    hint: 'shadow はローカルで集計します。active はモデルにも提案を送ります。off で無効にします。再起動後に反映されます。',
  },
  ko: {
    notes: '로컬 메모와 작업 기록 사용(Git 필요)',
    canvas: 'Coo가 SELF.md를 편집하고 내용을 모델에 전송하도록 허용',
    mode: '도구 사용 제안',
    hint: 'shadow는 로컬에서 집계합니다. active는 모델에도 제안을 보냅니다. off는 기능을 끕니다. 다시 시작하면 적용됩니다.',
  },
  fr: {
    notes: 'Activer les notes locales et le journal des tâches (Git requis)',
    canvas: 'Autoriser Coo à modifier SELF.md et à envoyer son contenu au modèle',
    mode: 'Conseils sur les outils',
    hint: 'shadow conserve des statistiques locales. active envoie aussi des conseils au modèle. off désactive les conseils. Redémarrez pour appliquer les modifications.',
  },
  de: {
    notes: 'Lokale Notizen und Aufgabenprotokoll aktivieren (Git erforderlich)',
    canvas: 'Coo darf SELF.md bearbeiten und den Inhalt an das Modell senden',
    mode: 'Hinweise zur Werkzeugnutzung',
    hint: 'shadow zählt lokal. active sendet zusätzlich Hinweise an das Modell. off schaltet die Funktion aus. Änderungen gelten nach dem Neustart.',
  },
  'es-419': {
    notes: 'Activar notas locales y registro de tareas (requiere Git)',
    canvas: 'Permitir que Coo edite SELF.md y envíe su contenido al modelo',
    mode: 'Sugerencias sobre herramientas',
    hint: 'shadow guarda estadísticas locales. active también envía sugerencias al modelo. off desactiva la función. Reinicia para aplicar los cambios.',
  },
  'pt-BR': {
    notes: 'Ativar notas locais e registro de tarefas (requer Git)',
    canvas: 'Permitir que Coo edite SELF.md e envie o conteúdo ao modelo',
    mode: 'Sugestões sobre ferramentas',
    hint: 'shadow mantém estatísticas locais. active também envia sugestões ao modelo. off desativa a função. Reinicie para aplicar as alterações.',
  },
  it: {
    notes: 'Attiva le note locali e il registro delle attività (richiede Git)',
    canvas: 'Consenti a Coo di modificare SELF.md e inviarne il contenuto al modello',
    mode: 'Suggerimenti sugli strumenti',
    hint: 'shadow registra statistiche locali. active invia anche suggerimenti al modello. off disattiva la funzione. Riavvia per applicare le modifiche.',
  },
  ru: {
    notes: 'Включить локальные заметки и журнал задач (требуется Git)',
    canvas: 'Разрешить Coo изменять SELF.md и отправлять содержимое модели',
    mode: 'Подсказки по инструментам',
    hint: 'shadow собирает локальную статистику. active также отправляет подсказки модели. off отключает функцию. Изменения вступят в силу после перезапуска.',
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
