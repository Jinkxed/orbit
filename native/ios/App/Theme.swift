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

    private func color(_ name: String, forFooter: Bool = false) -> Color {
        let rgba = colors?[name] ?? Self.builtIns[0].colors![name]!
        let alpha = Double(rgba & 255) / 255
        // Flatten translucent file themes against their scheme before shading the
        // footer. Its rim and navigation must share one opaque background.
        let ground = light == true ? 255 * (1 - alpha) : 0
        let offset: Double = ground == 0 && rgba >> 8 == 0 ? 9 : -9
        func channel(_ shift: Int) -> Double {
            let value = Double((rgba >> shift) & 255)
            guard forFooter else { return value / 255 }
            return min(255, max(0, value * alpha + ground + offset)) / 255
        }
        return Color(.sRGB, red: channel(24), green: channel(16), blue: channel(8), opacity: forFooter ? 1 : alpha)
    }

    // File themes keep their original surfaces. Only generated palettes have a contrast-tested tint.
    func tinted(_ color: Color) -> Color { color.opacity(tint ?? 0) }
    var scheme: ColorScheme { light == true ? .light : .dark }
    var canvas: Color { color("canvas") }

    // Step down from the canvas like the desktop footer, or lift pure black.
    var footer: Color { color("canvas", forFooter: true) }

    // File themes can put a label right at the contrast threshold on the canvas.
    // Keep its color whenever it also works on the footer.
    func footerLabel(selected: Bool) -> Color {
        let label = selected ? primary : secondary
        guard tint == nil else { return label }
        let environment = EnvironmentValues()
        let ground = footer.resolve(in: environment)
        let ink = label.resolve(in: environment)
        func blend(_ front: Float, _ back: Float) -> Double {
            Double(back + (front - back) * ink.opacity)
        }
        let painted = Color(.sRGB, red: blend(ink.red, ground.red), green: blend(ink.green, ground.green),
                            blue: blend(ink.blue, ground.blue))
        func luminance(_ color: Color.Resolved) -> Float {
            0.2126 * color.linearRed + 0.7152 * color.linearGreen + 0.0722 * color.linearBlue
        }
        let bg = luminance(ground), fg = luminance(painted.resolve(in: environment))
        guard (max(bg, fg) + 0.05) / (min(bg, fg) + 0.05) < 4.5 else { return label }
        return bg > 0.18 ? .black : .white
    }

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
