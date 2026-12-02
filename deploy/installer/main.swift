import CryptoKit
import Darwin
import Foundation

private let sqlite = "node_modules/better-sqlite3/build/Release/better_sqlite3.node"
private let sbom = "provenance/runtime-sbom.json"
private let limits: [String: Int] = [
    "node": 192 << 20, "caddy": 64 << 20, "patrick-host-controller": 8 << 20,
    "runtime.signed.json": 64 << 20, "pins.json": 256 << 10, "sbom.json": 256 << 10,
    "bootstrap.mjs": 512 << 10, "node.LICENSE": 1 << 20, "caddy.LICENSE": 1 << 20,
]
private let executables = ["node", "caddy", "patrick-host-controller"]
private struct Refusal: Error { let code: String }
private func require(_ condition: Bool, _ code: String) throws {
    if !condition { throw Refusal(code: code) }
}

private struct Schema: Codable, Equatable { let min: Int; let max: Int }
private struct Member: Decodable { let bytes: Int; let sha256: String }
private struct Target: Decodable {
    let members: [String: Member]
    let sqliteSha256: String
    let runtimeSbomSha256: String
}
private struct Manifest: Decodable {
    let format: String
    let version: String
    let sourceCommit: String
    let schema: Schema
    let targets: [String: Target]
    let keySha256: String
    let entrySha256: String
}
private struct Candidate: Decodable {
    struct Identity: Decodable {
        struct Platform: Decodable { let os: String; let arch: String }
        struct Source: Decodable { let commit: String }
        struct Runtime: Decodable {
            struct Addon: Decodable { let path: String; let bytes: Int; let sha256: String }
            let node: String
            let modules: String
            let native: Addon
        }
        let format: String
        let profile: String
        let version: String
        let source: Source
        let target: Platform
        let schema: Schema
        let runtime: Runtime
        let sbomSha256: String
    }
    struct Manifest: Decodable { let identity: Identity }
    struct File: Decodable { let path: String; let data: String }
    let format: String
    let manifest: Manifest
    let files: [File]
}

private func sha256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private func isDigest(_ text: String) -> Bool {
    text.utf8.count == 64 && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

private func nativeArchitecture() throws -> String {
    #if arch(arm64)
    return "arm64"
    #elseif arch(x86_64)
    var translated: Int32 = 0
    var size = MemoryLayout<Int32>.size
    if sysctlbyname("sysctl.proc_translated", &translated, &size, nil, 0) != 0 {
        try require(errno == ENOENT, "ARCHITECTURE")
    }
    return translated == 1 ? "arm64" : "x64"
    #else
    throw Refusal(code: "ARCHITECTURE")
    #endif
}

private func readMember(_ directory: Int32, _ name: String, limit: Int, exact: Int? = nil) throws -> Data {
    let fd = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    try require(fd >= 0, "MEMBER")
    defer { close(fd) }
    var info = stat()
    try require(fstat(fd, &info) == 0 && (info.st_mode & S_IFMT) == S_IFREG && info.st_nlink == 1, "MEMBER")
    try require(info.st_size > 0 && info.st_size <= limit, "SIZE")
    let size = Int(info.st_size)
    try require(exact == nil || exact == size, "SIZE")
    var data = Data(count: size)
    try data.withUnsafeMutableBytes { (buffer: UnsafeMutableRawBufferPointer) in
        guard let base = buffer.baseAddress else { throw Refusal(code: "SIZE") }
        var offset = 0
        while offset < size {
            let count = read(fd, base.advanced(by: offset), size - offset)
            if count < 0 && errno == EINTR { continue }
            try require(count > 0, "MEMBER")
            offset += count
        }
    }
    try require(fstat(fd, &info) == 0 && info.st_size == size, "SIZE")
    return data
}

// Inspect thin native Mach-O without executing it or invoking developer tools.
private func requireMachO(_ data: Data, _ arch: String, type: UInt32) throws {
    try require(data.count >= 32, "ARCHITECTURE")
    func word(_ offset: Int) -> UInt32 {
        data.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self)) }
    }
    let cpu: UInt32 = arch == "arm64" ? 0x0100000c : 0x01000007
    let subtype: UInt32 = arch == "arm64" ? 0 : 3
    let count = Int(word(16))
    let end = 32 + Int(word(20))
    try require(word(0) == 0xfeedfacf && word(4) == cpu && (word(8) & 0x00ffffff) == subtype &&
        word(12) == type && count > 0 && count <= 256 && end <= data.count, "ARCHITECTURE")
    var offset = 32
    var macOS = false
    for _ in 0..<count {
        try require(offset + 8 <= end, "ARCHITECTURE")
        let command = word(offset)
        let length = Int(word(offset + 4))
        try require(length >= 8 && length % 8 == 0 && offset + length <= end, "ARCHITECTURE")
        if command == 0x32 { // LC_BUILD_VERSION
            try require(!macOS && length >= 24 && word(offset + 8) == 1, "ARCHITECTURE")
            macOS = true
        }
        if command == 0x24 { // LC_VERSION_MIN_MACOSX
            try require(!macOS && length == 16, "ARCHITECTURE")
            macOS = true
        }
        offset += length
    }
    try require(macOS && offset == end, "ARCHITECTURE")
}

private func verifyCandidate(_ bytes: Data, _ manifest: Manifest, _ target: Target, _ arch: String) throws {
    let candidate = try JSONDecoder().decode(Candidate.self, from: bytes)
    let identity = candidate.manifest.identity
    try require(candidate.format == "patrick-emitted-runtime-envelope-v1" &&
        identity.format == "patrick-emitted-runtime-material-identity-v6" && identity.profile == "deployment-complete" &&
        identity.target.os == "darwin" && identity.target.arch == arch &&
        identity.version == manifest.version && identity.source.commit == manifest.sourceCommit &&
        identity.schema == manifest.schema && identity.runtime.node == "v26.13.0" && identity.runtime.modules == "147", "RELEASE")
    let native = identity.runtime.native
    try require(native.path == sqlite && native.bytes > 0 && native.bytes <= 16 << 20 &&
        native.sha256 == target.sqliteSha256 && identity.sbomSha256 == target.runtimeSbomSha256, "RELEASE")
    try require(candidate.files.count <= 10_000, "SIZE")
    for (path, digest) in [(sqlite, native.sha256), (sbom, identity.sbomSha256)] {
        let matches = candidate.files.filter { $0.path == path }
        try require(matches.count == 1, "MEMBER")
        guard let data = Data(base64Encoded: matches[0].data), sha256(data) == digest else {
            throw Refusal(code: "DIGEST")
        }
        if path == sqlite {
            try require(native.bytes == data.count, "SIZE")
            try requireMachO(data, arch, type: 8)
        }
    }
}

private struct Verified {
    let manifest: Manifest
    let manifestBytes: Data
    let signature: Data
    let arch: String
    let target: Target
    let files: [String: Data]
}

private func verify(_ bundle: String) throws -> Verified {
    let root = open(bundle, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    try require(root >= 0, "BUNDLE")
    defer { close(root) }
    let manifestBytes = try readMember(root, "install-manifest.json", limit: 32 << 10)
    let signature = try readMember(root, "install-manifest.ed25519", limit: 64, exact: 64)
    guard let rawKey = Data(base64Encoded: releaseVerificationKey) else { throw Refusal(code: "SIGNATURE") }
    let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: rawKey)
    try require(publicKey.isValidSignature(signature, for: manifestBytes), "SIGNATURE")
    let manifest = try JSONDecoder().decode(Manifest.self, from: manifestBytes)
    try require(manifest.format == "patrick-darwin-installer-v1" && manifest.keySha256 == sha256(rawKey) &&
        isDigest(manifest.entrySha256) &&
        Set(manifest.targets.keys) == Set(["arm64", "x64"]) && manifest.schema.min > 0 &&
        manifest.schema.min <= manifest.schema.max, "MANIFEST")
    for target in manifest.targets.values {
        try require(Set(target.members.keys) == Set(limits.keys), "MANIFEST")
        for (name, member) in target.members {
            try require(member.bytes > 0 && member.bytes <= limits[name]! && isDigest(member.sha256), "MANIFEST")
        }
    }
    let arch = try nativeArchitecture()
    guard let target = manifest.targets[arch] else { throw Refusal(code: "ARCHITECTURE") }
    let directory = openat(root, arch, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    try require(directory >= 0, "BUNDLE")
    defer { close(directory) }
    var files: [String: Data] = [:]
    for (name, member) in target.members {
        let data = try readMember(directory, name, limit: limits[name]!, exact: member.bytes)
        try require(sha256(data) == member.sha256, "DIGEST")
        files[name] = data
    }
    for name in executables { try requireMachO(files[name]!, arch, type: 2) }
    try verifyCandidate(files["runtime.signed.json"]!, manifest, target, arch)
    return Verified(manifest: manifest, manifestBytes: manifestBytes, signature: signature, arch: arch, target: target, files: files)
}

private func secureParent(_ path: String) throws -> Int32 {
    try require(path.hasPrefix("/") && path != "/", "DESTINATION")
    let names = path.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
    var fd = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    do {
        for (index, name) in names.enumerated() {
            try require(!name.isEmpty && name != "." && name != ".." && fd >= 0, "DESTINATION")
            let next = openat(fd, String(name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            close(fd)
            fd = next
            var info = stat()
            try require(fd >= 0 && fstat(fd, &info) == 0, "DESTINATION")
            let isPrivate = info.st_mode & 0o022 == 0
            let isSticky = info.st_uid == 0 && info.st_mode & S_ISVTX != 0
            let owns = info.st_uid == geteuid()
            try require(index == names.count - 1 ? owns && isPrivate : (owns || info.st_uid == 0) && (isPrivate || isSticky), "DESTINATION")
            if let acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED) {
                defer { acl_free(UnsafeMutableRawPointer(acl)) }
                var entry: acl_entry_t?
                var nextEntry = Int32(ACL_FIRST_ENTRY.rawValue)
                while acl_get_entry(acl, nextEntry, &entry) == 0 {
                    var tag = ACL_UNDEFINED_TAG
                    try require(acl_get_tag_type(entry, &tag) == 0 && tag == ACL_EXTENDED_DENY, "DESTINATION")
                    nextEntry = Int32(ACL_NEXT_ENTRY.rawValue)
                }
            }
        }
        return fd
    } catch {
        if fd >= 0 { close(fd) }
        throw error
    }
}

private func writeFile(_ bytes: Data, _ path: String, mode: mode_t = 0o400) throws {
    try bytes.write(to: URL(fileURLWithPath: path), options: .withoutOverwriting)
    try require(chmod(path, mode) == 0, "DESTINATION")
}

private func stage(_ release: Verified, at destination: String) throws {
    guard let slash = destination.lastIndex(of: "/"), slash != destination.startIndex else {
        throw Refusal(code: "DESTINATION")
    }
    let parent = String(destination[..<slash])
    let name = String(destination[destination.index(after: slash)...])
    try require(!name.isEmpty && name != "." && name != ".." && !name.hasPrefix(".patrick-stage-"), "DESTINATION")
    let parentFD = try secureParent(parent)
    defer { close(parentFD) }
    var existing = stat()
    try require(fstatat(parentFD, name, &existing, AT_SYMLINK_NOFOLLOW) != 0 && errno == ENOENT, "DESTINATION")
    var volume = statfs()
    let required = release.files.values.reduce(Int64(40 << 20)) { $0 + Int64($1.count) }
    try require(fstatfs(parentFD, &volume) == 0 && volume.f_bsize > 0 &&
        volume.f_bavail >= UInt64((required + Int64(volume.f_bsize) - 1) / Int64(volume.f_bsize)), "CAPACITY")
    var template = Array((parent + "/.patrick-stage-XXXXXX").utf8CString)
    guard let draft = template.withUnsafeMutableBufferPointer({ buffer in mkdtemp(buffer.baseAddress).map { String(cString: $0) } }) else {
        throw Refusal(code: "DESTINATION")
    }
    var moved = false
    defer { if !moved { try? FileManager.default.removeItem(atPath: draft) } }
    let controller = "patrick-host-controller"
    let controllerDirectory = draft + "/controllers/" + release.target.members[controller]!.sha256
    try FileManager.default.createDirectory(atPath: controllerDirectory, withIntermediateDirectories: true)
    for (file, data) in release.files {
        let directory = file == controller ? controllerDirectory : draft
        try writeFile(data, directory + "/" + file, mode: executables.contains(file) ? 0o555 : 0o400)
    }
    try writeFile(release.manifestBytes, draft + "/install-manifest.json")
    try writeFile(release.signature, draft + "/install-manifest.ed25519")
    let child = Process()
    child.executableURL = URL(fileURLWithPath: draft + "/node")
    child.arguments = [draft + "/bootstrap.mjs", release.arch, controllerDirectory + "/" + controller]
    child.currentDirectoryURL = URL(fileURLWithPath: draft, isDirectory: true)
    child.environment = ["PATH": "/usr/bin:/bin", "HOME": draft, "TMPDIR": draft, "LC_ALL": "C"]
    child.standardInput = FileHandle.nullDevice
    child.standardOutput = FileHandle.nullDevice
    try child.run()
    child.waitUntilExit()
    try require(child.terminationReason == .exit && child.terminationStatus == 0, "RUNTIME")
    let draftName = String(draft.split(separator: "/").last!)
    try require(renameatx_np(parentFD, draftName, parentFD, name, UInt32(RENAME_EXCL)) == 0, "DESTINATION")
    moved = true
}

do {
    umask(0o077)
    let args = CommandLine.arguments
    try require(args.count == 3 && args[1] == "verify" || args.count == 4 && args[1] == "stage", "USAGE")
    let release = try verify(args[2])
    let stages = args[1] == "stage"
    if stages { try stage(release, at: args[3]) }
    let result = [
        "status": stages ? "staged" : "verified", "arch": release.arch, "version": release.manifest.version,
        "sourceCommit": release.manifest.sourceCommit, "manifestSha256": sha256(release.manifestBytes),
        "packageSha256": release.target.members["runtime.signed.json"]!.sha256,
    ]
    let output = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(decoding: output, as: UTF8.self))
} catch let error as Refusal {
    FileHandle.standardError.write(Data("INSTALLER_\(error.code)\n".utf8))
    exit(1)
} catch {
    FileHandle.standardError.write(Data("INSTALLER_INVALID\n".utf8))
    exit(1)
}
