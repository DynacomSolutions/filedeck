import UIKit

/// Hosts the Rune UI inside the safe area. The view behind it uses the launch background colour, so
/// the notch and home indicator areas match the app.
final class RuneViewController: UIViewController {
    private let runeView = RuneView()
    private lazy var qrPicker = QrPicker(presenter: self)

    override func viewDidLoad() {
        super.viewDidLoad()
        runeView.pickQr = { [weak self] request in
            self?.qrPicker.show { [weak self] kind, data in
                self?.runeView.finishQr(request, kind: kind, data: data) ?? false
            }
        }
        view.backgroundColor = UIColor(named: "LaunchBackground")
        runeView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(runeView)
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            runeView.topAnchor.constraint(equalTo: guide.topAnchor),
            runeView.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
            runeView.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            runeView.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
        ])
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
}
