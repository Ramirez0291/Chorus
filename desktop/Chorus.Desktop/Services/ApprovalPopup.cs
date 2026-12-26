using Chorus.Desktop.Models;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Graphics;
using WinRT.Interop;

namespace Chorus.Desktop.Services;

// 审批小弹窗：新审批到了，就在屏幕右下角弹一张置顶的小卡片。
// Windows 开着「勿扰」时系统通知只进通知中心、不弹横幅，审批又会过期，所以审批不只靠系统通知。
// 弹出时不抢焦点（不打断你正在打字的窗口）；审批处理掉或过期后自己收起。
// 卡片上的「去终端批准」和主窗口里一样：只打开终端，由人在终端里亲手确认。
internal sealed class ApprovalPopup
{
    private Window? _window;
    private Grid? _root;
    private string? _key;
    private readonly HashSet<string> _dismissed = new();
    private bool _destroying;

    public bool IsShowing => _key is not null;

    /// <summary>每次数据变化都同步一次：正在显示的那条审批没了，就收起</summary>
    public void Sync(IReadOnlyList<AttentionItem> attention)
    {
        if (_key is not null && !attention.Any(a => a.Key == _key)) Close();
    }

    public void Show(AttentionItem a, int pendingTotal, bool sound)
    {
        if (a.ApprovalId is null || _dismissed.Contains(a.Key)) return;
        _key = a.Key;
        try
        {
            EnsureWindow();
            Render(a, pendingTotal);
            Place();
            _window!.AppWindow.Show(false); // 不激活：不抢焦点
            if (sound) Native.MessageBeep(0x40);
            Log.Info($"审批弹窗：{a.ApprovalId}");
        }
        catch (Exception ex)
        {
            Log.Error("审批弹窗没能显示", ex);
            Close();
        }
    }

    private void EnsureWindow()
    {
        if (_window is not null) return;
        _root = new Grid { Style = Ui.S("PopupSurface"), Language = "zh-CN" };
        var w = new Window { Title = "Chorus · 审批", Content = _root };
        var aw = w.AppWindow;
        if (aw.Presenter is OverlappedPresenter p)
        {
            p.IsAlwaysOnTop = true;
            p.IsResizable = false;
            p.IsMaximizable = false;
            p.IsMinimizable = false;
            p.SetBorderAndTitleBar(true, false);
        }
        aw.IsShownInSwitchers = false;
        aw.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "Chorus.ico"));
        aw.Closing += (_, args) =>
        {
            if (_destroying) return;
            args.Cancel = true;
            Close();
        };
        _window = w;
    }

    private void Render(AttentionItem a, int pendingTotal)
    {
        var root = _root!;
        root.Children.Clear();
        root.RequestedTheme = App.Instance.Settings.Theme switch
        {
            "light" => ElementTheme.Light,
            "dark" => ElementTheme.Dark,
            _ => ElementTheme.Default,
        };

        var close = new Button { Style = Ui.S("ToolButtonStyle"), Content = new FontIcon { Glyph = "", FontSize = 12 } };
        ToolTipService.SetToolTip(close, "先不管（这条审批不会再弹）");
        close.Margin = new Thickness(0, 0, -6, 0); // 图标按钮自带留白，往外挪一点，叉号才和下面的框右边对齐
        close.Click += (_, _) =>
        {
            _dismissed.Add(a.Key);
            Close();
        };
        var head = Ui.Split(Ui.H(8, Ui.Icon("", "IconCaution", 16), Ui.Strong("有一条审批等你确认", wrap: false)), close);
        var meta = Ui.Num(Ui.Caption(Ui.Meta(a.TaskTitle, a.DispatchId is long d ? $"d{d}" : null, a.ExpiresAt is null ? null : Fmt.Countdown(a.ExpiresAt)), wrap: false));

        var approve = new Button { Content = "去终端批准…", Style = Ui.S("AccentButtonStyle") };
        approve.Click += (_, _) =>
        {
            _dismissed.Add(a.Key);
            Close();
            Pages.Parts.Decide("approve", a.ApprovalId!);
        };
        var deny = new Button { Content = "拒绝…" };
        deny.Click += (_, _) =>
        {
            _dismissed.Add(a.Key);
            Close();
            Pages.Parts.Decide("deny", a.ApprovalId!);
        };
        var open = new Button { Content = pendingTotal > 1 ? $"查看全部 {pendingTotal} 条" : "打开 Chorus" };
        open.Click += (_, _) =>
        {
            Close();
            App.Instance.ShowMainWindow("overview");
        };
        var body = Ui.V(12, Ui.V(4, head, meta), Ui.Code(a.Title, maxLines: 2), Ui.H(8, approve, deny, open));
        body.Margin = new Thickness(16, 10, 16, 14);
        body.VerticalAlignment = VerticalAlignment.Top;
        // 排好版才知道多高：按内容的实际高度把窗口调到正好
        body.SizeChanged += (_, _) => Place(body.ActualHeight + body.Margin.Top + body.Margin.Bottom);
        root.Children.Add(body);
    }

    private void Place(double contentHeight = 180)
    {
        if (_window is null) return;
        var aw = _window.AppWindow;
        var scale = _root?.XamlRoot?.RasterizationScale ?? Native.GetDpiForWindow(WindowNative.GetWindowHandle(_window)) / 96.0;
        var w = (int)(400 * scale);
        var h = (int)(Math.Max(120, contentHeight) * scale);
        // 没有标题栏时 ResizeClient 会多算一截标题栏高度：按现在的边框厚度自己换算外框尺寸
        if (aw.ClientSize.Width != w || Math.Abs(aw.ClientSize.Height - h) > 1)
            aw.Resize(new SizeInt32(w + (aw.Size.Width - aw.ClientSize.Width), h + (aw.Size.Height - aw.ClientSize.Height)));
        // 按整个窗口（含边框）的大小贴到工作区右下角
        var area = DisplayArea.Primary.WorkArea;
        var margin = (int)(14 * scale);
        aw.Move(new PointInt32(area.X + area.Width - aw.Size.Width - margin, area.Y + area.Height - aw.Size.Height - margin));
    }

    public void Close()
    {
        _key = null;
        _window?.AppWindow.Hide();
    }

    /// <summary>应用退出时真正关掉窗口</summary>
    public void Destroy()
    {
        if (_window is null) return;
        _destroying = true;
        var w = _window;
        _window = null;
        try
        {
            w.Close();
        }
        catch
        {
            // 忽略
        }
    }
}
