// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "swift-app",
    dependencies: [
        .package(url: "https://github.com/vapor/vapor.git", exact: "4.122.4"),
        .package(url: "https://github.com/apple/swift-nio.git", exact: "2.106.1"),
    ],
    targets: [
        .target(name: "Events"),
        .executableTarget(
            name: "app-vapor",
            dependencies: [
                "Events",
                .product(name: "Vapor", package: "vapor"),
                .product(name: "NIOPosix", package: "swift-nio"),
            ],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .executableTarget(
            name: "app-swift",
            dependencies: [
                "Events",
                .product(name: "NIOCore", package: "swift-nio"),
                .product(name: "NIOPosix", package: "swift-nio"),
                .product(name: "NIOHTTP1", package: "swift-nio"),
            ],
            swiftSettings: [
                .swiftLanguageMode(.v5),
            ]
        ),
    ]
)
