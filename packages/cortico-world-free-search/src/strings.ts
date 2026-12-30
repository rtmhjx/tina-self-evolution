import type { Language } from 'cortico/core/language.ts';

/** Text for people editing the search prompt. The browser and model can use different languages. */
interface PromptLabels {
  title: string;
  description: string;
  engines: string;
  mode: string;
}

export const PROMPT_LABELS: Record<Language, PromptLabels> = {
  zh: {
    title: '网页检索 · 环境提示词',
    description: '检索模式、查询隐私和外部资料的可信范围。',
    engines: '已启用、配置齐全且未在冷却的引擎。',
    mode: '当前模式为 fallback 或 multi。',
  },
  'zh-Hant': {
    title: '網頁搜尋 · 環境提示詞',
    description: '搜尋模式、查詢隱私及外部資料的可信範圍。',
    engines: '已啟用、設定完整且未在冷卻的搜尋引擎。',
    mode: '目前模式為 fallback 或 multi。',
  },
  en: {
    title: 'Web search · Environment prompt',
    description: 'Search mode, query privacy and trust in external sources.',
    engines: 'Configured and enabled engines outside their cooldown period.',
    mode: 'Current mode, fallback or multi.',
  },
  ja: {
    title: 'ウェブ検索 · 環境プロンプト',
    description: '検索モード、クエリのプライバシー、外部情報の信頼性。',
    engines: '設定済みで有効なエンジンのうち、待機期間中のものを除いた一覧。',
    mode: '現在のモードは fallback または multi です。',
  },
  ko: {
    title: '웹 검색 · 환경 프롬프트',
    description: '검색 모드, 검색어 보호 및 외부 자료의 신뢰도.',
    engines: '설정을 마치고 활성화한 엔진 중 대기 시간이 남지 않은 엔진.',
    mode: '현재 모드는 fallback 또는 multi입니다.',
  },
  fr: {
    title: 'Recherche web · Consigne d’environnement',
    description: 'Mode de recherche, confidentialité des requêtes et fiabilité des sources externes.',
    engines: 'Moteurs configurés et activés, hors période d’attente.',
    mode: 'Mode actuel, fallback ou multi.',
  },
  de: {
    title: 'Websuche · Umgebungsprompt',
    description: 'Suchmodus, Datenschutz bei Suchanfragen und Verlässlichkeit externer Quellen.',
    engines: 'Eingerichtete und aktivierte Suchmaschinen ohne laufende Wartezeit.',
    mode: 'Aktueller Modus, fallback oder multi.',
  },
  'es-419': {
    title: 'Búsqueda web · Instrucciones del entorno',
    description: 'Modo de búsqueda, privacidad de las consultas y fiabilidad de las fuentes externas.',
    engines: 'Motores configurados y habilitados que no están en período de espera.',
    mode: 'Modo actual, fallback o multi.',
  },
  'pt-BR': {
    title: 'Pesquisa na web · Instruções do ambiente',
    description: 'Modo de pesquisa, privacidade das consultas e confiabilidade das fontes externas.',
    engines: 'Mecanismos configurados e ativados fora do período de espera.',
    mode: 'Modo atual, fallback ou multi.',
  },
  it: {
    title: 'Ricerca web · Istruzioni di ambiente',
    description: 'Modalità di ricerca, riservatezza delle query e affidabilità delle fonti esterne.',
    engines: 'Motori configurati e abilitati che non sono in attesa.',
    mode: 'Modalità attuale, fallback o multi.',
  },
  ru: {
    title: 'Веб-поиск · Инструкции для среды',
    description: 'Режим поиска, конфиденциальность запросов и надёжность внешних источников.',
    engines: 'Включённые и настроенные поисковые системы без активной паузы.',
    mode: 'Текущий режим, fallback или multi.',
  },
};
