using Chorus.Desktop.Services;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;

namespace Chorus.Desktop;

// 自己写入口：先确认只开一个。已经有一个在跑，就把这次启动（双击、开始菜单、点通知）转交给它，自己退出。
public static class Program
{
    internal static string[] Args { get; private set; } = [];

    [STAThread]
    private static int Main(string[] args)
    {
        Args = args;
        WinRT.ComWrappersSupport.InitializeComWrappers();
        // Capturing a test home must never forward --screenshot (which exits
        // after capture) to someone's running desktop instance.
        var capture = args.Contains("--screenshot") || args.Contains("--flow-screenshot");
        if (!capture && RedirectToRunningInstance()) return 0;
        Application.Start(p =>
        {
            var context = new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread());
            SynchronizationContext.SetSynchronizationContext(context);
            _ = new App();
        });
        return 0;
    }

    private static bool RedirectToRunningInstance()
    {
        var main = AppInstance.FindOrRegisterForKey("Chorus.Desktop.Main");
        if (main.IsCurrent)
        {
            main.Activated += (_, e) => App.UI?.TryEnqueue(() => App.Instance.OnRedirected(e));
            return false;
        }
        var activation = AppInstance.GetCurrent().GetActivatedEventArgs();
        // 允许那边把窗口拉到前台
        Native.AllowSetForegroundWindow(main.ProcessId);
        var done = Native.CreateEventW(IntPtr.Zero, true, false, null);
        Task.Run(() =>
        {
            try
            {
                main.RedirectActivationToAsync(activation).AsTask().Wait(TimeSpan.FromSeconds(5));
            }
            finally
            {
                Native.SetEvent(done);
            }
        });
        Native.CoWaitForMultipleObjects(0, 0xFFFFFFFF, 1, [done], out _);
        return true;
    }
}
