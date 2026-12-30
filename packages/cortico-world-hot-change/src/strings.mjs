const prompts = {
  "zh": "本地注册的 World 和市场查询方式。",
  "zh-Hant": "本機註冊的 World 和市場查詢方式。",
  "en": "Local World registration and market lookup.",
  "ja": "ローカルに登録された World とマーケットの検索方法。",
  "ko": "로컬에 등록된 World와 마켓 검색 방법입니다.",
  "fr": "Enregistrement local des World et recherche sur la place de marché.",
  "de": "Lokale World-Registrierung und Suche auf dem Marktplatz.",
  "es-419": "Registro local de World y búsqueda en el catálogo de extensiones.",
  "pt-BR": "Registro local de World e busca no catálogo de extensões.",
  "it": "Registrazione locale dei World e ricerca nel catalogo delle estensioni.",
  "ru": "Локальная регистрация World и поиск в каталоге расширений.",
};

export const promptStrings = language => Object.hasOwn(prompts, language) ? prompts[language] : prompts.en;
