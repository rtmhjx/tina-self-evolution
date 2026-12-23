import SwiftUI
import AVFoundation
import UIKit

struct ScannerView: View {
    @Environment(\.dismiss) private var dismiss
    let onScan: (String) -> Void
    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                CameraScanner(onScan: onScan).ignoresSafeArea(edges: .bottom)
                Text("将电脑上的连接码放进画面。若无法使用相机，可返回手动填写。")
                    .font(.subheadline).padding(16).background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16)).padding()
            }.navigationTitle("扫描连接码").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } } }
        }
    }
}

private struct CameraScanner: UIViewControllerRepresentable {
    let onScan: (String) -> Void
    func makeUIViewController(context: Context) -> ScannerController { ScannerController(onScan: onScan) }
    func updateUIViewController(_ controller: ScannerController, context: Context) { }
    static func dismantleUIViewController(_ controller: ScannerController, coordinator: ()) { controller.stop() }
}

private final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "net.tina.coomobile.scanner")
    private let onScan: (String) -> Void
    private var preview: AVCaptureVideoPreviewLayer?
    private var found = false
    private var stopped = false // accessed on queue only
    init(onScan: @escaping (String) -> Void) { self.onScan = onScan; super.init(nibName: nil, bundle: nil) }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override func viewDidLoad() {
        super.viewDidLoad(); view.backgroundColor = .black
        AVCaptureDevice.requestAccess(for: .video) { [weak self] allowed in
            guard allowed, let self = self else { return }
            self.queue.async { self.configure() }
        }
    }
    private func configure() {
        guard !stopped else { return }
        guard let camera = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input) else { return }
        session.beginConfiguration(); session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { session.commitConfiguration(); return }
        session.addOutput(output); output.setMetadataObjectsDelegate(self, queue: .main); output.metadataObjectTypes = [.qr]
        session.commitConfiguration()
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let layer = AVCaptureVideoPreviewLayer(session: self.session); layer.videoGravity = .resizeAspectFill
            layer.frame = self.view.bounds; self.view.layer.insertSublayer(layer, at: 0); self.preview = layer
        }
        session.startRunning()
    }
    override func viewDidLayoutSubviews() { super.viewDidLayoutSubviews(); preview?.frame = view.bounds }
    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !found, let item = objects.first as? AVMetadataMachineReadableCodeObject,
              let value = item.stringValue, let url = URL(string: value), (try? CooEndpoint.parsePairURL(url)) != nil else { return }
        found = true; stop(); onScan(value)
    }
    func stop() { queue.async { [self] in stopped = true; if session.isRunning { session.stopRunning() } } }
}
