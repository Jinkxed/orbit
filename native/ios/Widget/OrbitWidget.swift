import ActivityKit
import SwiftUI
import WidgetKit

private struct Counts: View {
    let context: ActivityViewContext<OrbitActivity>

    var body: some View {
        let state = context.state
        HStack(spacing: 14) {
            Text("\(state.working) working")
            Text("\(state.needsYou) need\(state.needsYou == 1 ? "s" : "") you")
                .foregroundStyle(state.needsYou > 0 ? .orange : .primary)
            Text("\(state.completed) idle").foregroundStyle(.secondary)
        }.monospacedDigit().font(.subheadline.weight(.medium)).minimumScaleFactor(0.75)
        if state.failed > 0 {
            Label("\(state.failed) stopped", systemImage: "exclamationmark.circle").foregroundStyle(.orange)
        }
        HStack(spacing: 6) {
            if context.isStale { Label("Stale", systemImage: "clock") }
            if let refreshedAt = state.refreshedAt {
                Text("Updated \(Text(refreshedAt, style: .relative)) ago")
            } else {
                Text("Refresh time unavailable")
            }
        }.font(.caption).foregroundStyle(.secondary).monospacedDigit()
    }
}

@main struct OrbitWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: OrbitActivity.self) { context in
            VStack(alignment: .leading, spacing: 8) {
                Label("Orbit", systemImage: "circle.hexagongrid.fill").font(.headline)
                Counts(context: context)
            }.frame(maxWidth: .infinity, alignment: .leading).padding()
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label("Orbit", systemImage: "circle.hexagongrid.fill").font(.headline)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack { Counts(context: context) }.padding(.bottom, 4)
                }
            } compactLeading: {
                Image(systemName: "circle.hexagongrid.fill").foregroundStyle(.cyan)
            } compactTrailing: {
                summary(context)
            } minimal: {
                summary(context)
            }
        }
    }

    private func summary(_ context: ActivityViewContext<OrbitActivity>) -> some View {
        HStack(spacing: 3) {
            if context.isStale { Image(systemName: "clock").accessibilityLabel("Stale") }
            indicator(context.state)
        }.monospacedDigit()
    }

    @ViewBuilder private func indicator(_ state: OrbitActivity.ContentState) -> some View {
        if state.needsYou > 0 { Text("\(state.needsYou)!").foregroundStyle(.orange) }
        else if state.failed > 0 { Text("\(state.failed)!").foregroundStyle(.orange) }
        else if state.working == 0 { Image(systemName: "checkmark").foregroundStyle(.mint) }
        else { Text("\(state.working)") }
    }
}
