// Keep the original authorized snapshot as the authority. Fetch only that exact
// element through an automation client which does not implicitly focus controls.
// All COM calls stay on DSH's UIA MTA. Do not retry a failed pattern via another API.
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using C = Interop.UIAutomationClient;
using DeepSeek.Cua.Protocol;
namespace DeepSeek.Cua.Windows;

internal static class QuietPattern
{
    [ThreadStatic] static C.IUIAutomation2? automation;
    [ThreadStatic] static ConditionalWeakTable<WindowState,C.IUIAutomationElement>? roots;
    internal static void Observe(WindowState window, RequestContext context)
    {
        // Construct the client before the managed traversal creates provider proxies.
        roots ??= new();
        if (roots.TryGetValue(window,out _)) return;
        try {
            var client=automation ??= (C.IUIAutomation2)new C.CUIAutomation8();
            client.AutoSetFocus=0;
            if (client.AutoSetFocus!=0) return;
            var root=context.Ax(()=>client.ElementFromHandle(window.Handle));
            if (root!=null && root.CurrentNativeWindowHandle==window.Handle && root.CurrentProcessId==window.ProcessId)
                roots.Add(window,root);
        } catch (COMException) { context.Check(); } // reads remain available, actuation fails closed
    }
    static NativeFailure Refused() => new("UNSUPPORTED","No matching focus-neutral control. Nothing was dispatched. Read the window again without switching focus.");
    internal static Action Resolve(ElementReference reference, RequestContext context, AutomationPattern pattern, string? text=null)
    {
        var window=reference.Window;
        var item=reference.Element;
        var id=context.Ax(item.GetRuntimeId);
        var type=context.Ax(()=>item.Current.ControlType.Id);
        if (id is not { Length: >0 } || context.Ax(()=>item.Current.ProcessId)!=window.ProcessId) throw Refused();
        return () => context.Ax(() => {
            context.Check();
            DesktopSession.RequireInteractive();
            window.RequireControl();
            if (!window.IsCurrent || automation is not { } client || client.AutoSetFocus!=0 ||
                roots==null || !roots.TryGetValue(window,out var root) || root.CurrentNativeWindowHandle!=window.Handle ||
                root.CurrentProcessId!=window.ProcessId || !item.GetRuntimeId().SequenceEqual(id)) throw Refused();
            var match=root.FindFirst(C.TreeScope.TreeScope_Subtree,client.CreatePropertyCondition(AutomationElement.RuntimeIdProperty.Id,id));
            if (match==null || match.CurrentIsEnabled==0 || match.CurrentProcessId!=window.ProcessId ||
                match.CurrentControlType!=type || !match.GetRuntimeId().SequenceEqual(id)) throw Refused();
            var operation=match.GetCurrentPattern(pattern.Id);
            if (operation==null || client.AutoSetFocus!=0 || !window.IsCurrent) throw Refused();
            context.Check();
            if (pattern==InvokePattern.Pattern && operation is C.IUIAutomationInvokePattern invoke) invoke.Invoke();
            else if (pattern==SelectionItemPattern.Pattern && operation is C.IUIAutomationSelectionItemPattern select) select.Select();
            else if (pattern==TogglePattern.Pattern && operation is C.IUIAutomationTogglePattern toggle) toggle.Toggle();
            else if (pattern==ValuePattern.Pattern && text!=null && text.IndexOf('\0')<0 &&
                operation is C.IUIAutomationValuePattern value && value.CurrentIsReadOnly==0 && match.CurrentIsPassword==0) {
                context.Check();
                value.SetValue(text);
            } else throw Refused();
            return true;
        });
    }
}
