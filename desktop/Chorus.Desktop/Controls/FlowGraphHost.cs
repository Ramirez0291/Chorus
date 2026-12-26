using System.Text.Json;
using Chorus.Desktop.Services;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;
using Windows.Storage.Streams;
using Windows.UI;

namespace Chorus.Desktop.Controls;

// 纯离线 WebView2 宿主，「协作图」和「改动」两个视图共用一个页面：
// - 懒加载：仅当用户切到这两个视图时初始化；隐藏进托盘时自动挂起（TrySuspendAsync）降低占用。
// - 零网络端口：经 SetVirtualHostNameToFolderMapping 映射本地 Assets/flow 目录，并拦截一切外部网络请求。
// - 双向通信：仅走 PostWebMessageAsJson / WebMessageReceived。
internal sealed class FlowGraphHost : UserControl
{
    private const string VirtualHost = "flow.chorus.local";
    private const string VirtualOrigin = "https://flow.chorus.local/";

    private readonly Grid _root = new();
    private readonly Border _placeholder;
    private readonly TextBlock _placeholderText;
    private WebView2? _webView;
    private CoreWebView2? _core;
    private bool _initializing;
    private bool _ready;
    private bool _suspended;
    private bool _disposed;
    private bool _hasGraph;
    private bool _hasChanges;
    private bool _showChanges;
    private bool _listMode;
    private readonly ScrollViewer _list = new();
    private string? _pendingGraphJson;
    private string? _pendingChangesJson;
    private object? _changesState;
    private string? _pendingFocusNodeId;

    public event Action<string?>? NodeSelected;
    public event Action<string>? NodeOpenRequested;
    public event Action? RefreshRequested;
    public event Action<string>? ExportRequested;
    /// <summary>open 切到「改动」视图；fetch 拉取远端</summary>
    public event Action<string>? ChangesRequested;

    public bool IsReady => _ready && _core is not null && !_disposed;
    public bool IsListMode => _listMode;
    public bool HasRendered => _ready && (_showChanges ? _hasChanges : _hasGraph) && !_disposed;

    public FlowGraphHost()
    {
        _placeholderText = Ui.Caption("正在初始化离线信息流画布…");
        var placeholderBox = Ui.V(8,
            new ProgressRing { IsActive = true, Width = 28, Height = 28, HorizontalAlignment = HorizontalAlignment.Center },
            _placeholderText);
        placeholderBox.HorizontalAlignment = HorizontalAlignment.Center;
        placeholderBox.VerticalAlignment = VerticalAlignment.Center;
        _placeholder = new Border
        {
            HorizontalAlignment = HorizontalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Stretch,
            Child = placeholderBox,
        };
        _root.Children.Add(_placeholder);
        Content = _root;

        ActualThemeChanged += (_, _) => SyncTheme();
        App.Instance.ThemeChanged += SyncTheme;
    }

    public async Task EnsureInitializedAsync()
    {
        if (_disposed || _listMode) return;
        if (_core is not null)
        {
            Resume();
            return;
        }
        if (_initializing) return;
        _initializing = true;

        try
        {
            var flowDir = Path.Combine(AppContext.BaseDirectory, "Assets", "flow");
            if (!File.Exists(Path.Combine(flowDir, "index.html")))
            {
                UseList();
                return;
            }

            var webView = new WebView2
            {
                HorizontalAlignment = HorizontalAlignment.Stretch,
                VerticalAlignment = VerticalAlignment.Stretch,
                DefaultBackgroundColor = ShellBgColor(),
                Visibility = Visibility.Collapsed,
            };
            _webView = webView;
            _root.Children.Insert(0, webView);

            var userData = Path.Combine(AppSettings.Dir, "WebView2");
            Directory.CreateDirectory(userData);
            var env = await CoreWebView2Environment.CreateWithOptionsAsync(null, userData, null);
            await webView.EnsureCoreWebView2Async(env);
            if (_disposed)
            {
                webView.Close();
                return;
            }

            var core = webView.CoreWebView2 ?? throw new InvalidOperationException("WebView2 未能创建画布实例");
            _core = core;

            // 禁用浏览器壳默认热键与右键菜单，保持桌面端克制体验
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsPinchZoomEnabled = false;
#if !DEBUG
            core.Settings.AreDevToolsEnabled = false;
#endif

            // 严格离线隔离：只允许 https://flow.chorus.local/* 本地静态映射，拦截一切外部请求
            core.SetVirtualHostNameToFolderMapping(VirtualHost, flowDir, CoreWebView2HostResourceAccessKind.Allow);
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += (_, args) =>
            {
                var uri = args.Request.Uri ?? "";
                if (!uri.StartsWith(VirtualOrigin, StringComparison.OrdinalIgnoreCase) &&
                    !uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
                {
                    args.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked Offline", "");
                }
            };
            core.NavigationStarting += (_, args) =>
            {
                var uri = args.Uri ?? "";
                if (!uri.StartsWith(VirtualOrigin, StringComparison.OrdinalIgnoreCase))
                    args.Cancel = true;
            };
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.WebMessageReceived += OnWebMessageReceived;

            ApplyCoreTheme(core);
            core.Navigate(VirtualOrigin + "index.html");
        }
        catch (Exception ex)
        {
            Log.Error("WebView2 信息流画布初始化失败", ex);
            UseList();
        }
        finally
        {
            _initializing = false;
        }
    }

    public void PushGraphElement(JsonElement graphElement)
    {
        if (_listMode)
        {
            RenderList(graphElement);
            return;
        }
        var raw = graphElement.GetRawText();
        PushGraphRawJson(raw);
    }

    public void PushGraphRawJson(string rawGraphJson)
    {
        _pendingGraphJson = rawGraphJson;
        if (!_ready || _core is null || _disposed) return;
        if (_suspended) Resume();
        try
        {
            // 直接拼装外层信封，避免大 JSON 二次反序列化开销
            _core.PostWebMessageAsJson("{\"type\":\"graph\",\"data\":" + rawGraphJson + "}");
            _hasGraph = true;
        }
        catch (Exception ex)
        {
            Log.Error("推送信息流图数据失败", ex);
        }
    }

    /// <summary>页面里显示「改动」还是协作图</summary>
    public void ShowChanges(bool show)
    {
        _showChanges = show;
        if (_ready) PostObject(new { type = "view", view = show ? "changes" : "graph" });
    }

    /// <summary>换项目时传 null，页面回到读取中</summary>
    public void PushChanges(JsonElement? changes)
    {
        _pendingChangesJson = changes?.GetRawText();
        if (_suspended) Resume();
        PostChanges();
    }

    private void PostChanges()
    {
        _hasChanges = false;
        if (!_ready || _core is null || _disposed) return;
        try
        {
            _core.PostWebMessageAsJson("{\"type\":\"changes\",\"data\":" + (_pendingChangesJson ?? "null") + "}");
            _hasChanges = _pendingChangesJson is not null;
        }
        catch (Exception ex)
        {
            Log.Error("推送改动数据失败", ex);
        }
    }

    public void SetChangesState(string? problem, bool fetching)
    {
        _changesState = new { type = "changesState", problem, fetching };
        if (_ready) PostObject(_changesState);
        else if (_listMode && problem is not null) ShowText(problem);
    }

    /// <summary>画布不可用时，用文字版代替</summary>
    public void ShowText(string text)
    {
        var body = Ui.V(8, Ui.Caption("WebView2 画布不可用，已改成文字版。重启 Chorus 可重试。"), Ui.Mono(text));
        body.Margin = new Thickness(16);
        _list.HorizontalScrollBarVisibility = ScrollBarVisibility.Auto;
        _list.Content = body;
    }

    public void FocusNode(string nodeId)
    {
        _pendingFocusNodeId = nodeId;
        if (!_ready || _core is null || _disposed) return;
        PostObject(new { type = "focus", nodeId });
    }

    public void SelectNode(string? nodeId)
    {
        if (!_ready || _core is null || _disposed) return;
        PostObject(new { type = "select", nodeId });
    }

    public async Task SuspendAsync()
    {
        if (_core is null || _suspended || _disposed) return;
        try
        {
            if (_webView is not null) _webView.Visibility = Visibility.Collapsed;
            _suspended = await _core.TrySuspendAsync();
        }
        catch
        {
            // 挂起失败静默容错，不影响托盘隐藏
        }
    }

    public void Resume()
    {
        if (_core is null || _disposed) return;
        try
        {
            if (_suspended)
            {
                _core.Resume();
                _suspended = false;
            }
            if (_webView is not null && _ready) _webView.Visibility = Visibility.Visible;
            SyncTheme();
        }
        catch
        {
        }
    }

    public async Task<bool> CapturePreviewPngAsync(string filePath)
    {
        if (_core is null || !_ready || _disposed) return false;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(filePath))!);
            using var stream = new InMemoryRandomAccessStream();
            await _core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
            stream.Seek(0);
            using var reader = new DataReader(stream);
            var size = (uint)stream.Size;
            await reader.LoadAsync(size);
            var bytes = new byte[size];
            reader.ReadBytes(bytes);
            await File.WriteAllBytesAsync(filePath, bytes);
            return true;
        }
        catch (Exception ex)
        {
            Log.Error("WebView2 截图失败", ex);
            return false;
        }
    }

    public void DisposeHost()
    {
        if (_disposed) return;
        _disposed = true;
        App.Instance.ThemeChanged -= SyncTheme;
        if (_core is not null)
        {
            _core.WebMessageReceived -= OnWebMessageReceived;
            _core = null;
        }
        if (_webView is not null)
        {
            try { _webView.Close(); } catch { }
            _root.Children.Remove(_webView);
            _webView = null;
        }
    }

    private void OnWebMessageReceived(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        try
        {
            using var doc = JsonDocument.Parse(args.WebMessageAsJson);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            var type = root.TryGetProperty("type", out var tProp) ? tProp.GetString() : null;
            switch (type)
            {
                case "ready":
                    _ready = true;
                    _placeholder.Visibility = Visibility.Collapsed;
                    if (_webView is not null) _webView.Visibility = Visibility.Visible;
                    SyncTheme();
                    ShowChanges(_showChanges);
                    if (_changesState is not null) PostObject(_changesState);
                    PostChanges();
                    if (_pendingGraphJson is not null) PushGraphRawJson(_pendingGraphJson);
                    if (_pendingFocusNodeId is not null)
                    {
                        var f = _pendingFocusNodeId;
                        _pendingFocusNodeId = null;
                        PostObject(new { type = "focus", nodeId = f });
                    }
                    break;
                case "select":
                    var selId = root.TryGetProperty("nodeId", out var sProp) && sProp.ValueKind == JsonValueKind.String
                        ? sProp.GetString()
                        : null;
                    NodeSelected?.Invoke(selId);
                    break;
                case "openNode":
                    var openId = root.TryGetProperty("nodeId", out var oProp) ? oProp.GetString() : null;
                    if (!string.IsNullOrEmpty(openId)) NodeOpenRequested?.Invoke(openId!);
                    break;
                case "refresh":
                    RefreshRequested?.Invoke();
                    break;
                case "changes":
                    var action = root.TryGetProperty("action", out var aProp) ? aProp.GetString() : null;
                    if (action is "open" or "fetch") ChangesRequested?.Invoke(action);
                    break;
                case "export":
                    var fmt = root.TryGetProperty("format", out var fProp) ? fProp.GetString() : null;
                    if (fmt is "svg" or "html" or "mermaid" or "json") ExportRequested?.Invoke(fmt);
                    break;
            }
        }
        catch (Exception ex)
        {
            Log.Error("处理信息流画布消息出错", ex);
        }
    }

    private void SyncTheme()
    {
        if (_disposed) return;
        var dark = IsDarkTheme();
        if (_webView is not null) _webView.DefaultBackgroundColor = ShellBgColor();
        if (_core is not null) ApplyCoreTheme(_core);
        if (_ready && _core is not null && !_suspended)
            PostObject(new { type = "theme", mode = dark ? "dark" : "light" });
    }

    private void ApplyCoreTheme(CoreWebView2 core)
    {
        var dark = IsDarkTheme();
        core.Profile.PreferredColorScheme = dark
            ? CoreWebView2PreferredColorScheme.Dark
            : CoreWebView2PreferredColorScheme.Light;
    }

    private bool IsDarkTheme()
    {
        if (ActualTheme != ElementTheme.Default) return ActualTheme == ElementTheme.Dark;
        if (App.Instance.Window?.Content is FrameworkElement fe) return fe.ActualTheme == ElementTheme.Dark;
        return Application.Current.RequestedTheme == ApplicationTheme.Dark;
    }

    private Color ShellBgColor() => IsDarkTheme()
        ? Color.FromArgb(0xFF, 0x14, 0x15, 0x18)
        : Color.FromArgb(0xFF, 0xF6, 0xF7, 0xF9);

    private void PostObject(object payload)
    {
        if (_core is null || _disposed) return;
        try
        {
            _core.PostWebMessageAsJson(JsonSerializer.Serialize(payload, Json.Options));
        }
        catch
        {
        }
    }

    private void UseList()
    {
        if (_disposed) return;
        _listMode = true;
        if (_webView is not null)
        {
            try { _webView.Close(); } catch { }
            _root.Children.Remove(_webView);
            _webView = null;
            _core = null;
        }
        _placeholder.Visibility = Visibility.Visible;
        _placeholder.Child = _list;
        _list.Content = Ui.Caption("画布不可用，正在加载项目活动…");
        if (_pendingGraphJson is null) return;
        using var doc = JsonDocument.Parse(_pendingGraphJson);
        RenderList(doc.RootElement);
        _pendingGraphJson = null;
    }

    private void RenderList(JsonElement graph)
    {
        var body = Ui.V(8, Ui.Caption("WebView2 画布不可用，已切换到项目活动列表。重启 Chorus 可重试。"));
        body.Margin = new Thickness(16);
        _list.HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled;
        if (graph.TryGetProperty("lanes", out var lanes))
        {
            var sessions = lanes.EnumerateArray().Where(l => l.GetProperty("kind").GetString() == "session").ToList();
            body.Children.Add(Ui.SectionHeader("最近会话", sessions.Count > 8 ? $"显示 8 / {sessions.Count}" : $"{sessions.Count} 个"));
            foreach (var lane in sessions.Take(8))
            {
                var title = lane.GetProperty("label").GetString() ?? "";
                var source = lane.GetProperty("sublabel").GetString();
                var time = lane.GetProperty("endedAt").GetInt64();
                body.Children.Add(Ui.Card(Ui.V(3, Ui.Strong(title), Ui.Caption(Ui.Meta(source, Fmt.RelativeUnix(time))))));
            }
        }
        if (graph.TryGetProperty("workingChanges", out var changes) && changes.GetProperty("total").TryGetInt32(out var count) && count > 0)
        {
            body.Children.Add(Ui.SectionHeader("未提交", $"{count} 个文件"));
            body.Children.Add(Ui.Caption("当前 Git 状态，无法仅凭文件变化判断修改者。"));
            var shown = 0;
            foreach (var group in changes.GetProperty("groups").EnumerateArray())
            {
                var files = group.GetProperty("files").EnumerateArray().Select(f => f.GetString()).ToList();
                shown += files.Count;
                body.Children.Add(Ui.Card(Ui.V(6, Ui.Strong(group.GetProperty("checkout").GetString() ?? ""),
                    Ui.Text(string.Join("\n", files), "CaptionSecondary", select: true))));
            }
            if (count > shown) body.Children.Add(Ui.Caption($"另有 {count - shown} 个文件未列出"));
        }
        _list.Content = body;
    }
}
