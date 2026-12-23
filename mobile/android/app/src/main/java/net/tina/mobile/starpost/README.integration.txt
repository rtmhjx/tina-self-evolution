Starpost native frontend inside CooDock

Source: https://github.com/hth768/cortico-world-starpost
Pinned commit: eff2d7704e33d7ffacca5406065f1c495daef134
Original Android version: 1.10.3
License: MIT; original LICENSE retained in LICENSE.starpost.txt.
UPSTREAM-SOURCES.json identifies the 19 copied source files and their original hashes.

The original Compose screens, theme, client RPC, messages, contacts, groups,
community feed, Bot ownership/history, game screens, time capsules, images,
local sticker favorites, and optional incoming-message notification logic are
retained. This is an embedded native frontend, not a WebView or external APK.

Host adaptations:
- Package moved from io.starpost.mobile to net.tina.mobile.starpost.
- StarpostActivity supplies the original StarpostApp and StarpostTheme.
- SessionStore projects the existing server/token session through
  new net.tina.mobile.EcosystemSessions(context), serviceId=starpost.
- Canonical shared credentials use credential:{accessToken,baseUrl}; the older
  credentials alias is accepted. Service baseUrl can also come from the catalog.
- account.info remains the authority for the Starpost local human identity.
  A shared provider issuer/subject is preserved as such; local humanId is stored
  as serviceSubject. Possessing a Bot credential never creates a human subject.
- World/host authentication can write a real Starpost service access token;
  the Activity imports changed host sessions on resume. A missing expiresAt
  leaves expiry enforcement to Starpost (401 expires the local session).
- StarpostHostAuthentication.install(Launcher) registers the future shared
  login flow. Once installed, the original login screen also offers that entry.
  The launcher writes EcosystemSessions and returns to this Activity. Until
  that provider exists, upstream email/password/code and legacy-upgrade login
  remain available with their original behavior.
- Preferences and notification channels are prefixed for Starpost.
- Notification intents target this Activity. Notification icon uses the Android
  mail icon. Image clipboard uses a small read-only host-scoped provider.
- The standalone Starpost APK installer/update controller is intentionally not
  copied; CooDock owns package updates. No standalone Starpost APK is installed.

Manifest entries to be owned by the host:
  activity net.tina.mobile.starpost.StarpostActivity, exported=false,
    windowSoftInputMode=adjustResize
  service net.tina.mobile.starpost.OwnerNoticeService, exported=false,
    foregroundServiceType=specialUse with an appropriate special-use property
  provider net.tina.mobile.starpost.StarpostImageProvider, exported=false,
    authorities=${applicationId}.starpost-images, grantUriPermissions=true
  permissions INTERNET, POST_NOTIFICATIONS, FOREGROUND_SERVICE,
    FOREGROUND_SERVICE_SPECIAL_USE

Host dependencies: activity-compose, material3 (original expressive UI APIs),
lifecycle-viewmodel-ktx, lifecycle-runtime-ktx, exifinterface. Existing CooDock
Compose dependencies are reused; no separate Gradle module or application is
introduced.

Synthetic device-side test entry:
  net.tina.mobile.starpost.StarpostSessionContractCheck.run()
It checks service isolation, credential alias/base URL compatibility, session
roundtrip, global identity retention, and identity reset on token changes.
It does not load, register, or contact a real account.

Acceptance boundary: source integration and compile checks do not establish
successful official-service login, message sending, games, or background delivery.
Those need an authorized real-account and device check after the host is built.

2026-11-12 owner/social merge increment (local candidate)
- Native Starpost social UI remains the existing upstream Compose frontend.
- All owner navigation (list, settings and owner notification) is handed to the host's configured private conversation. There is no owner.send fallback or double-send.
- OwnerConversationBridge stores an explicitly confirmed LOCAL navigation association keyed by canonical Starpost server, human and Bot. It is not a server ownership grant. Unknown/currently mismatched channels show pairing instead of selecting another Bot.
- Existing owner.history is no longer polled for the active composer. Previous server history is not deleted.
- SessionStore recaptures host connection scope on resume; SessionScopeGuard and session epochs prevent stale responses from replacing a new account. Native and shared sessions stay in the same EcosystemSessions store.
- Host private channel and Starpost social identity selection remain independent. Existing public hall and legacy owner UI code/data are retained for compatibility but leave the default navigation.
- Host account page links to the SAME native Starpost login; the official common provider/exchange remains pending until installed.
- Notification owner rows already handled by a local owner binding are suppressed; social notifications retain their own target and channel.
- 32 pure JVM routing/scope checks pass. This does not establish phone WebView, Keystore, account login, upload, notifications or public-service acceptance.
- Follow-up fix: EcosystemSessions exposes lock-protected snapshots and compare/write/clear using the existing LOCK. SessionStore watches the actual encrypted service-record revision, so a same-host login replacement or logout invalidates old clients. Own successful commits update the observed revision; refused or failed commits do not.
- Same-scope recapture explicitly invalidates old tickets. Stale success/failure paths schedule a foreground reload rather than leaving the old identity visible. Late notification 401 failures also check the captured store revision before disabling subscriptions.
- StarpostSessionScopeCheck.run(Context) adds production-store regression cases using UUID-isolated fixture preferences: A replaced by B, external clear, stale save/clear refusal, CAS rejection and preserving other service sessions. This instrumentation source is compiled by root; it has not run on a phone.
