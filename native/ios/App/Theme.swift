import SwiftUI

// BuiltIns.swift is generated from Orbit's desktop color themes by build.sh.
// The Mac sends just an ID for those themes and resolved RGBA for a file theme.
struct MobileTheme: Codable, Sendable, Identifiable, Hashable {
    let id: String
    var label: String?
    var light: Bool?
    var colors: [String: UInt32]?
    var tint: Double?

    static func resolve(override: String, mac: MobileTheme?) -> MobileTheme {
        if let chosen = builtIns.first(where: { $0.id == override }) { return chosen }
        if let mac {
            if let match = builtIns.first(where: { $0.id == mac.id }) { return match }
            if let colors = mac.colors, mac.light != nil,
               builtIns[0].colors!.keys.allSatisfy({ colors[$0] != nil }) { return mac }
        }
        return builtIns[0]
    }

    private func color(_ name: String) -> Color {
        let rgba = colors?[name] ?? Self.builtIns[0].colors![name]!
        func channel(_ shift: Int) -> Double { Double((rgba >> shift) & 255) / 255 }
        return Color(.sRGB, red: channel(24), green: channel(16), blue: channel(8), opacity: channel(0))
    }

    // File themes keep their original surfaces. Only generated palettes have a contrast-tested tint.
    func tinted(_ color: Color) -> Color { color.opacity(tint ?? 0) }
    var scheme: ColorScheme { light == true ? .light : .dark }
    var canvas: Color { color("canvas") }
    var surface: Color { color("surface") }
    var primary: Color { color("primary") }
    var secondary: Color { color("secondary") }
    var accent: Color { color("accent") }
    var border: Color { color("border") }
    var warning: Color { color("warning") }
    var needsYou: Color { color("needsYou") }
    var working: Color { color("working") }
    var recent: Color { color("recent") }
    var ready: Color { color("ready") }
}

extension EnvironmentValues {
    @Entry var orbitTheme = MobileTheme.builtIns[0]
}
