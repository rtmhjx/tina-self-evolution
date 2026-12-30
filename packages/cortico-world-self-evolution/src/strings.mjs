const prompts = {
  "zh": {"description": "当前工作区的默认目录和可用能力。", "syntaxHint": "写入诊断提示。", "capabilities": "当前配置提供的能力。"},
  "zh-Hant": {"description": "目前工作區的預設目錄和可用功能。", "syntaxHint": "寫入診斷提示。", "capabilities": "目前設定提供的功能。"},
  "en": {"description": "Default directory and enabled workspace capabilities.", "syntaxHint": "Write diagnostics.", "capabilities": "Enabled capabilities."},
  "ja": {"description": "ワークスペースの既定のディレクトリと利用できる機能。", "syntaxHint": "書き込みの診断情報。", "capabilities": "有効な機能。"},
  "ko": {"description": "작업 공간의 기본 디렉터리와 사용 가능한 기능입니다.", "syntaxHint": "쓰기 진단 정보입니다.", "capabilities": "활성화된 기능입니다."},
  "fr": {"description": "Dossier par défaut et fonctions disponibles dans cet espace de travail.", "syntaxHint": "Diagnostic des écritures.", "capabilities": "Fonctions activées."},
  "de": {"description": "Standardverzeichnis und aktivierte Funktionen im Arbeitsbereich.", "syntaxHint": "Diagnose für Schreibvorgänge.", "capabilities": "Aktivierte Funktionen."},
  "es-419": {"description": "Directorio predeterminado y funciones disponibles en el espacio de trabajo.", "syntaxHint": "Diagnóstico de escritura.", "capabilities": "Funciones habilitadas."},
  "pt-BR": {"description": "Diretório padrão e funções disponíveis na área de trabalho.", "syntaxHint": "Diagnóstico de gravação.", "capabilities": "Funções habilitadas."},
  "it": {"description": "Cartella predefinita e funzioni disponibili nello spazio di lavoro.", "syntaxHint": "Diagnostica di scrittura.", "capabilities": "Funzioni attive."},
  "ru": {"description": "Папка по умолчанию и доступные функции рабочего пространства.", "syntaxHint": "Диагностика записи.", "capabilities": "Включённые функции."},
};

export const promptStrings = language => Object.hasOwn(prompts, language) ? prompts[language] : prompts.en;
