import SwiftUI

@main struct MilkCooApp: App {
    @StateObject private var store = CooStore()
    @Environment(\.scenePhase) private var scenePhase
    var body: some Scene {
        WindowGroup {
            ContentView().environmentObject(store)
                .preferredColorScheme(.dark)
                .onAppear { WorldAlerts.shared.configure(); _ = DiagnosticLog.shared }
                .onOpenURL { url in Task { await store.pair(url: url) } }
                .onChange(of: scenePhase) { phase in
                    let state: DiagnosticLabel = phase == .active ? .active : phase == .background ? .background : .inactive
                    DiagnosticLog.shared.record(.app, [.result: .label(state)])
                }
                .task(id: scenePhase) {
                    guard scenePhase == .active else { return }
                    while !Task.isCancelled {
                        await store.sync()
                        do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { break }
                    }
                }
        }
    }
}
