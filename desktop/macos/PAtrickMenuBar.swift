import Cocoa
import Foundation

final class PAtrickMenuBarDelegate: NSObject, NSApplicationDelegate {
  private var statusItem: NSStatusItem!
  private var statusMenuItem: NSMenuItem!
  private var launchAtLoginItem: NSMenuItem!

  private let stateLock = NSLock()
  private var serverProcess: Process?
  private var activeUrl: String = "http://127.0.0.1:7777"
  private var isRestarting = false

  private lazy var isChinese: Bool = {
    Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true
  }()

  private func t(_ zh: String, _ en: String) -> String {
    return isChinese ? zh : en
  }

  private var env: [String: String] {
    return ProcessInfo.processInfo.environment
  }

  private var dataDir: String {
    if let custom = env["PATRICK_DATA_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
      return NSString(string: custom).expandingTildeInPath
    }
    return FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".patrick/local").path
  }

  private var workspaceDir: String {
    if let custom = env["PATRICK_WORKSPACE_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
      return NSString(string: custom).expandingTildeInPath
    }
    return URL(fileURLWithPath: dataDir).appendingPathComponent("workspace").path
  }

  private var logsDir: String {
    return FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/Logs/PAtrick").path
  }

  private var launchAgentPlistPath: String {
    return FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/LaunchAgents/ai.alphastrategy.patrick.local.plist").path
  }

  private func resolveAppDir() -> String? {
    let fm = FileManager.default
    var candidates: [String] = []
    if let custom = env["PATRICK_APP_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
      candidates.append(NSString(string: custom).expandingTildeInPath)
    }
    if let resUrl = Bundle.main.resourceURL {
      candidates.append(resUrl.appendingPathComponent("app").path)
    }
    candidates.append(fm.homeDirectoryForCurrentUser.appendingPathComponent(".patrick/app").path)
    for dir in candidates {
      let entry = URL(fileURLWithPath: dir).appendingPathComponent("apps/service/src/server.ts").path
      if fm.fileExists(atPath: entry) {
        return dir
      }
    }
    return nil
  }

  private func resolveNodeBin() -> String? {
    let fm = FileManager.default
    var candidates: [String] = []
    if let custom = env["PATRICK_NODE_BIN"]?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
      candidates.append(NSString(string: custom).expandingTildeInPath)
    }
    if let resUrl = Bundle.main.resourceURL {
      candidates.append(resUrl.appendingPathComponent("node/bin/node").path)
    }
    candidates.append(fm.homeDirectoryForCurrentUser.appendingPathComponent(".patrick/runtime/node/bin/node").path)
    candidates.append("/opt/homebrew/bin/node")
    candidates.append("/usr/local/bin/node")
    candidates.append("/usr/bin/node")
    for bin in candidates {
      if fm.isExecutableFile(atPath: bin) {
        return bin
      }
    }
    let whichProc = Process()
    whichProc.executableURL = URL(fileURLWithPath: "/usr/bin/which")
    whichProc.arguments = ["node"]
    let pipe = Pipe()
    whichProc.standardOutput = pipe
    do {
      try whichProc.run()
      whichProc.waitUntilExit()
      if whichProc.terminationStatus == 0 {
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        if let found = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !found.isEmpty, fm.isExecutableFile(atPath: found) {
          return found
        }
      }
    } catch {
      // Ignore fallback lookup failure.
    }
    return nil
  }

  private func readRuntimeUrl(matchingPid: Int32? = nil) -> String? {
    let metaPath = URL(fileURLWithPath: dataDir).appendingPathComponent("runtime.json").path
    guard let data = FileManager.default.contents(atPath: metaPath),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let url = obj["url"] as? String else {
      return nil
    }
    if let expected = matchingPid, let pidNum = obj["pid"] as? NSNumber {
      if pidNum.int32Value != expected {
        return nil
      }
    }
    return url
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let bundleId = Bundle.main.bundleIdentifier ?? "ai.alphastrategy.patrick.menubar"
    let myPid = ProcessInfo.processInfo.processIdentifier
    let otherInstances = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
      .filter { $0.processIdentifier != myPid }
    if !otherInstances.isEmpty {
      let existingUrl = readRuntimeUrl() ?? "http://127.0.0.1:7777/"
      if let target = URL(string: existingUrl) {
        NSWorkspace.shared.open(target)
      }
      NSApp.terminate(nil)
      return
    }

    setupStatusMenu()
    DispatchQueue.global(qos: .userInitiated).async {
      self.startManagedService(openOnReady: true)
    }
  }

  func applicationWillTerminate(_ notification: Notification) {
    stopManagedService()
  }

  private func setupStatusMenu() {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let button = statusItem.button {
      button.title = "PAtrick"
      button.toolTip = t("PAtrick 本地个人智能助手", "PAtrick Local Workbench")
    }

    let menu = NSMenu()
    statusMenuItem = NSMenuItem(
      title: t("状态：正在启动...", "Status: Starting..."),
      action: nil,
      keyEquivalent: ""
    )
    statusMenuItem.isEnabled = false
    menu.addItem(statusMenuItem)
    menu.addItem(NSMenuItem.separator())

    let openWorkbench = NSMenuItem(
      title: t("打开工作台", "Open Workbench"),
      action: #selector(handleOpenWorkbench(_:)),
      keyEquivalent: "o"
    )
    openWorkbench.target = self
    menu.addItem(openWorkbench)

    let openSetup = NSMenuItem(
      title: t("初始引导与 AI 配置", "Setup & AI Configuration"),
      action: #selector(handleOpenSetup(_:)),
      keyEquivalent: ","
    )
    openSetup.target = self
    menu.addItem(openSetup)

    let restartItem = NSMenuItem(
      title: t("重启服务", "Restart Service"),
      action: #selector(handleRestartService(_:)),
      keyEquivalent: "r"
    )
    restartItem.target = self
    menu.addItem(restartItem)

    menu.addItem(NSMenuItem.separator())

    launchAtLoginItem = NSMenuItem(
      title: t("登录时自动启动", "Start at Login"),
      action: #selector(handleToggleLaunchAtLogin(_:)),
      keyEquivalent: ""
    )
    launchAtLoginItem.target = self
    launchAtLoginItem.state = FileManager.default.fileExists(atPath: launchAgentPlistPath) ? .on : .off
    menu.addItem(launchAtLoginItem)

    let openWorkspaceItem = NSMenuItem(
      title: t("打开 Markdown 工作区", "Open Markdown Workspace"),
      action: #selector(handleOpenWorkspace(_:)),
      keyEquivalent: ""
    )
    openWorkspaceItem.target = self
    menu.addItem(openWorkspaceItem)

    let openLogsItem = NSMenuItem(
      title: t("打开运行日志", "Open Logs"),
      action: #selector(handleOpenLogs(_:)),
      keyEquivalent: ""
    )
    openLogsItem.target = self
    menu.addItem(openLogsItem)

    menu.addItem(NSMenuItem.separator())

    let quitItem = NSMenuItem(
      title: t("退出 PAtrick", "Quit PAtrick"),
      action: #selector(handleQuit(_:)),
      keyEquivalent: "q"
    )
    quitItem.target = self
    menu.addItem(quitItem)

    statusItem.menu = menu
  }

  private func updateStatusText(_ text: String) {
    DispatchQueue.main.async {
      self.statusMenuItem?.title = text
    }
  }

  private func openBrowser(pathSuffix: String) {
    stateLock.lock()
    let base = activeUrl.hasSuffix("/") ? String(activeUrl.dropLast()) : activeUrl
    stateLock.unlock()
    let normalizedSuffix = pathSuffix.hasPrefix("/") ? pathSuffix : "/\(pathSuffix)"
    if let url = URL(string: "\(base)\(normalizedSuffix)") {
      DispatchQueue.main.async {
        NSWorkspace.shared.open(url)
      }
    }
  }

  private func httpGetOk(urlString: String) -> Bool {
    guard let url = URL(string: urlString) else { return false }
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    var req = URLRequest(url: url, timeoutInterval: 1.5)
    req.httpMethod = "GET"
    let task = URLSession.shared.dataTask(with: req) { _, resp, err in
      if err == nil, let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) {
        ok = true
      }
      sem.signal()
    }
    task.resume()
    _ = sem.wait(timeout: .now() + 2.0)
    return ok
  }

  private func detectNeedsSetup(baseUrl: String) -> Bool {
    guard let sessionUrl = URL(string: "\(baseUrl)/api/v1/session/local") else { return false }
    let sem1 = DispatchSemaphore(value: 0)
    var sessionCookie: String?
    var sessionReq = URLRequest(url: sessionUrl, timeoutInterval: 2.5)
    sessionReq.httpMethod = "POST"
    sessionReq.setValue(baseUrl, forHTTPHeaderField: "Origin")
    sessionReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
    sessionReq.httpBody = "{}".data(using: .utf8)
    URLSession.shared.dataTask(with: sessionReq) { _, resp, err in
      if err == nil, let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) {
        for (rawKey, rawVal) in http.allHeaderFields {
          if let key = rawKey as? String, key.lowercased() == "set-cookie",
             let headerVal = rawVal as? String,
             let tokenStart = headerVal.range(of: "patrick_session=") {
            let tail = headerVal[tokenStart.lowerBound...]
            let endIdx = tail.firstIndex(where: { $0 == ";" || $0 == "," }) ?? tail.endIndex
            sessionCookie = String(tail[..<endIdx]).trimmingCharacters(in: .whitespaces)
            break
          }
        }
      }
      sem1.signal()
    }.resume()
    _ = sem1.wait(timeout: .now() + 3.0)

    guard let statusUrl = URL(string: "\(baseUrl)/api/v1/setup/status") else { return false }
    let sem2 = DispatchSemaphore(value: 0)
    var needsSetup = false
    var statusReq = URLRequest(url: statusUrl, timeoutInterval: 2.5)
    statusReq.httpMethod = "GET"
    if let cookie = sessionCookie, !cookie.isEmpty {
      statusReq.setValue(cookie, forHTTPHeaderField: "Cookie")
    }
    URLSession.shared.dataTask(with: statusReq) { data, resp, err in
      if err == nil,
         let http = resp as? HTTPURLResponse,
         (200...299).contains(http.statusCode),
         let payload = data,
         let json = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] {
        let needed = (json["needs_setup"] as? Bool) ?? false
        let dismissed = (json["dismissed"] as? Bool) ?? false
        needsSetup = needed && !dismissed
      }
      sem2.signal()
    }.resume()
    _ = sem2.wait(timeout: .now() + 3.0)
    return needsSetup
  }

  private func openAppendLogHandle() -> FileHandle? {
    let fm = FileManager.default
    try? fm.createDirectory(atPath: logsDir, withIntermediateDirectories: true, attributes: nil)
    let logFile = URL(fileURLWithPath: logsDir).appendingPathComponent("menubar.log").path
    if !fm.fileExists(atPath: logFile) {
      fm.createFile(atPath: logFile, contents: nil, attributes: nil)
    }
    guard let handle = FileHandle(forWritingAtPath: logFile) else { return nil }
    handle.seekToEndOfFile()
    return handle
  }

  private func startManagedService(openOnReady: Bool) {
    guard let appDir = resolveAppDir() else {
      updateStatusText(t("错误：未找到 PAtrick 应用目录", "Error: PAtrick app directory not found"))
      return
    }
    guard let nodeBin = resolveNodeBin() else {
      updateStatusText(t("错误：未找到 Node.js (>= 22.13)", "Error: Node.js (>= 22.13) not found"))
      return
    }

    stopManagedService()
    updateStatusText(t("状态：正在启动...", "Status: Starting..."))

    let fm = FileManager.default
    try? fm.createDirectory(atPath: dataDir, withIntermediateDirectories: true, attributes: nil)
    try? fm.createDirectory(atPath: workspaceDir, withIntermediateDirectories: true, attributes: nil)

    let process = Process()
    process.executableURL = URL(fileURLWithPath: nodeBin)
    process.currentDirectoryURL = URL(fileURLWithPath: appDir)
    process.arguments = [
      "--env-file-if-exists=\(appDir)/.env",
      "--experimental-transform-types",
      "--import",
      "\(appDir)/scripts/ts-loader.mjs",
      "\(appDir)/apps/service/src/server.ts",
    ]

    var childEnv = env
    let nodeDir = URL(fileURLWithPath: nodeBin).deletingLastPathComponent().path
    let existingPath = childEnv["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
    childEnv["PATH"] = "\(nodeDir):\(existingPath)"
    childEnv["PATRICK_PROFILE"] = "local"
    childEnv["PATRICK_HOST"] = childEnv["PATRICK_HOST"] ?? "127.0.0.1"
    childEnv["PATRICK_PORT"] = childEnv["PATRICK_PORT"] ?? "7777"
    childEnv["PATRICK_AUTO_PORT"] = "1"
    childEnv["PATRICK_DATA_DIR"] = dataDir
    process.environment = childEnv

    if let logHandle = openAppendLogHandle() {
      process.standardOutput = logHandle
      process.standardError = logHandle
    }

    process.terminationHandler = { [weak self] _ in
      guard let self = self else { return }
      self.stateLock.lock()
      let restarting = self.isRestarting
      self.stateLock.unlock()
      if !restarting {
        self.updateStatusText(self.t("状态：已停止", "Status: Stopped"))
      }
    }

    do {
      try process.run()
    } catch {
      updateStatusText(t("错误：服务启动失败", "Error: Failed to start service"))
      return
    }

    let childPid = process.processIdentifier
    stateLock.lock()
    serverProcess = process
    stateLock.unlock()

    var readyUrl: String?
    for _ in 0..<120 {
      if !process.isRunning {
        updateStatusText(t("错误：服务异常退出，请查看日志", "Error: Service exited unexpectedly (see logs)"))
        return
      }
      let candidate = readRuntimeUrl(matchingPid: childPid) ?? "http://127.0.0.1:7777"
      if httpGetOk(urlString: "\(candidate)/healthz") {
        readyUrl = candidate
        break
      }
      Thread.sleep(forTimeInterval: 0.2)
    }

    guard let healthyUrl = readyUrl else {
      updateStatusText(t("错误：服务启动超时，请查看日志", "Error: Service health timeout (see logs)"))
      return
    }

    stateLock.lock()
    activeUrl = healthyUrl
    stateLock.unlock()
    updateStatusText(t("运行中：\(healthyUrl)", "Running: \(healthyUrl)"))

    if openOnReady {
      let targetPath = detectNeedsSetup(baseUrl: healthyUrl) ? "/setup" : "/"
      openBrowser(pathSuffix: targetPath)
    }
  }

  private func stopManagedService() {
    stateLock.lock()
    let proc = serverProcess
    serverProcess = nil
    stateLock.unlock()

    guard let running = proc, running.isRunning else { return }
    running.terminate()
    for _ in 0..<30 {
      if !running.isRunning { break }
      Thread.sleep(forTimeInterval: 0.1)
    }
  }

  @objc private func handleOpenWorkbench(_ sender: Any?) {
    openBrowser(pathSuffix: "/")
  }

  @objc private func handleOpenSetup(_ sender: Any?) {
    openBrowser(pathSuffix: "/setup")
  }

  @objc private func handleRestartService(_ sender: Any?) {
    stateLock.lock()
    isRestarting = true
    stateLock.unlock()
    DispatchQueue.global(qos: .userInitiated).async {
      self.startManagedService(openOnReady: false)
      self.stateLock.lock()
      self.isRestarting = false
      self.stateLock.unlock()
    }
  }

  @objc private func handleToggleLaunchAtLogin(_ sender: Any?) {
    guard let appDir = resolveAppDir(), let nodeBin = resolveNodeBin() else { return }
    let enabled = FileManager.default.fileExists(atPath: launchAgentPlistPath)
    let flag = enabled ? "--uninstall" : "--install"
    DispatchQueue.global(qos: .userInitiated).async {
      let proc = Process()
      proc.executableURL = URL(fileURLWithPath: nodeBin)
      proc.currentDirectoryURL = URL(fileURLWithPath: appDir)
      proc.arguments = [
        "\(appDir)/scripts/install-launchagent.mjs",
        flag,
        "--data-dir", self.dataDir,
        "--node", nodeBin,
      ]
      try? proc.run()
      proc.waitUntilExit()
      let nowEnabled = FileManager.default.fileExists(atPath: self.launchAgentPlistPath)
      DispatchQueue.main.async {
        self.launchAtLoginItem?.state = nowEnabled ? .on : .off
      }
    }
  }

  @objc private func handleOpenWorkspace(_ sender: Any?) {
    try? FileManager.default.createDirectory(atPath: workspaceDir, withIntermediateDirectories: true, attributes: nil)
    NSWorkspace.shared.open(URL(fileURLWithPath: workspaceDir))
  }

  @objc private func handleOpenLogs(_ sender: Any?) {
    try? FileManager.default.createDirectory(atPath: logsDir, withIntermediateDirectories: true, attributes: nil)
    NSWorkspace.shared.open(URL(fileURLWithPath: logsDir))
  }

  @objc private func handleQuit(_ sender: Any?) {
    stopManagedService()
    NSApp.terminate(nil)
  }
}

let app = NSApplication.shared
let delegate = PAtrickMenuBarDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
