import Foundation

/// GET /api/hosts/history: each host's memory, swap, disk and busy runners by
/// day, from its heartbeats (the coordinator's from its own per-minute samples).
/// `cockpit hosts --history N` prints it.
public struct HostHistory: Codable, Sendable, Equatable {
    public struct Day: Codable, Sendable, Equatable {
        public var day: String
        public var samples: Int
        public var memFreePctP10: Double?
        public var swapSamples: Int?
        public var swapinsPerSecP50: Double?
        public var swapinsPerSecP90: Double?
        public var swapUsedMbP50: Double?
        public var diskFreeGbP10: Double?
        public var busyAvg: Double?
    }

    public struct Host: Codable, Sendable, Equatable {
        public var id: String
        public var days: [Day]
    }

    public var days: Int
    public var hosts: [Host]

    public static func decode(_ data: Data) throws -> HostHistory {
        try JSONDecoder().decode(HostHistory.self, from: data)
    }

    /// The table as the command line prints it.
    public func text() -> String {
        func num(_ v: Double?, _ digits: Int = 1) -> String { v.map { String(format: "%.\(digits)f", $0) } ?? "–" }
        func pad(_ s: String, _ w: Int) -> String { String(repeating: " ", count: max(0, w - s.count)) + s }
        var out = ["Host vitals by day, last \(days) day(s), today included"]
        if hosts.isEmpty { out.append("  no samples in the window") }
        for h in hosts {
            out.append(h.id)
            out.append("  day         samples  free mem p10  swap-ins/s p50  p90  swap used p50  disk free p10  busy avg")
            for d in h.days {
                out.append("  " + d.day
                    + pad(String(d.samples), 9)
                    + pad(num(d.memFreePctP10, 0) + (d.memFreePctP10 == nil ? "" : "%"), 14)
                    + pad(num(d.swapinsPerSecP50), 16)
                    + pad(num(d.swapinsPerSecP90), 5)
                    + pad(num(d.swapUsedMbP50.map { $0 / 1024 }) + (d.swapUsedMbP50 == nil ? "" : " GB"), 15)
                    + pad(num(d.diskFreeGbP10) + (d.diskFreeGbP10 == nil ? "" : " GB"), 15)
                    + pad(num(d.busyAvg), 10))
            }
        }
        out.append("– is a value the host did not record. Swap in use is what is parked there, not pressure: read free memory and swap-ins.")
        return out.joined(separator: "\n")
    }
}
