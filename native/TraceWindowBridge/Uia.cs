using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

// UI Automation reads and the exact invoke of the resident bridge, in the shape the pinned engine
// (winapp 0.7.1, MIT, licenses/winapp.txt) prints. One cached request replaces its per-property calls.
// The selector rule is the engine's, because its click, value and focus commands resolve the same ids:
// prefix-name-hash from control type, AutomationId or Name, and RuntimeId; an AutomationId that occurs
// once below the root replaces it. Whatever this file cannot answer exactly it refuses with
// uia_not_served before any effect, and the caller asks the engine instead.
internal static partial class Program
{
    private static readonly string[] ControlTypes = ["Button", "Calendar", "CheckBox", "ComboBox", "Edit", "Hyperlink", "Image", "ListItem", "List", "Menu", "MenuBar",
        "MenuItem", "ProgressBar", "RadioButton", "ScrollBar", "Slider", "Spinner", "StatusBar", "Tab", "TabItem", "Text", "ToolBar", "ToolTip", "Tree", "TreeItem", "Custom",
        "Group", "Thumb", "DataGrid", "DataItem", "Document", "SplitButton", "Window", "Pane", "Header", "HeaderItem", "Table", "TitleBar", "Separator", "SemanticZoom", "AppBar"];
    private static readonly Dictionary<string, string> SelectorPrefixes = new()
    {
        ["Button"] = "btn", ["Edit"] = "txt", ["CheckBox"] = "chk", ["ComboBox"] = "cmb", ["ListItem"] = "itm", ["TabItem"] = "tab", ["Tab"] = "tab", ["Image"] = "img",
        ["Text"] = "lbl", ["Pane"] = "pn", ["Window"] = "win", ["Group"] = "grp", ["Hyperlink"] = "lnk", ["MenuItem"] = "mnu", ["MenuBar"] = "mnb", ["Menu"] = "mnu",
        ["List"] = "lst", ["Tree"] = "tre", ["TreeItem"] = "tri", ["DataGrid"] = "grd", ["DataItem"] = "dat", ["RadioButton"] = "rdo", ["Slider"] = "sld",
        ["ProgressBar"] = "prg", ["ScrollBar"] = "scr", ["ToolBar"] = "tlb", ["StatusBar"] = "stb", ["TitleBar"] = "ttl", ["SplitButton"] = "spl", ["Separator"] = "sep",
        ["Document"] = "doc", ["Header"] = "hdr", ["HeaderItem"] = "hdi", ["ToolTip"] = "tip", ["Thumb"] = "thm", ["Table"] = "tbl"
    };
    private const int UiaRuntimeId = 30000, UiaBounds = 30001, UiaProcessId = 30002, UiaControlType = 30003, UiaName = 30005, UiaEnabled = 30010, UiaAutomationId = 30011, UiaClassName = 30012,
        UiaPassword = 30019, UiaOffscreen = 30022, HasExpand = 30028, HasInvoke = 30031, HasSelectionItem = 30036, HasToggle = 30041, HasValue = 30043, ValueValue = 30045,
        ExpandState = 30070, IsSelected = 30079, ToggleState = 30086, UiaLegacyDescription = 30093, UiaFullDescription = 30159, UiaAriaRole = 30101, ScopeElement = 1, ScopeChild = 2, ScopeDescendants = 4, ScopeSubtree = 7;
    private const int MaxUiaNodes = 60000, MaxUiaDepth = 64, MaxUiaReply = 1500000;
    private static readonly JsonSerializerOptions UiaJson = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        MaxDepth = 256, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private static readonly Lazy<IUIAutomation> automation = new(() => (IUIAutomation)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("e22ad333-b25f-460c-83d0-0581107395c9") /* CUIAutomation8 */)!)!);
    private static IUIAutomation Automation => automation.Value;

    private sealed class UiaNode
    {
        [JsonIgnore] public IUIAutomationElement Element = null!;
        // The id made from the runtime id, which the focus reply uses; Selector may be the AutomationId instead.
        [JsonIgnore] public string? Slug;
        public string? Selector { get; set; }
        public string Type { get; set; } = "";
        public string? Name { get; set; }
        public string? AutomationId { get; set; }
        public string? ClassName { get; set; }
        public string? Value { get; set; }
        // What a field holds, for the caller. Never set for a password field or anything inside one.
        public string? FieldValue { get; set; }
        public string? ToggleState { get; set; }
        public bool? Selected { get; set; }
        public string? ExpandState { get; set; }
        public bool? Heading { get; set; }
        public bool IsEnabled { get; set; }
        public bool IsOffscreen { get; set; }
        public bool IsInvokable { get; set; }
        public bool? HasMoreChildren { get; set; }
        public int? OffscreenLeftOut { get; set; }
        public int X { get; set; }
        public int Y { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public List<UiaNode>? Children { get; set; }
    }

    private static BridgeException NotServed(string reason) => new("uia_not_served", reason);
    private static (nint Hwnd, uint Pid) UiaTarget(string[] args, int length)
    {
        if (args.Length != length || !long.TryParse(args[1], out var raw) || raw <= 0 || !uint.TryParse(args[2], out var pid) || pid == 0)
            throw new BridgeException("invalid_arguments", "A UIA operation requires its exact HWND and PID.");
        Guard(new nint(raw), pid);
        return (new nint(raw), pid);
    }

    private static IUIAutomationCacheRequest UiaCache(int scope, params int[] properties)
    {
        var request = Automation.CreateCacheRequest();
        foreach (var property in properties) request.AddProperty(property);
        request.TreeScope = scope;
        return request;
    }
    private static IUIAutomationCacheRequest NodeCache(int scope) => UiaCache(scope, UiaRuntimeId, UiaBounds, UiaControlType, UiaName, UiaEnabled, UiaAutomationId, UiaClassName,
        UiaOffscreen, HasExpand, HasInvoke, HasSelectionItem, HasToggle, HasValue, ValueValue, ExpandState, IsSelected, ToggleState, UiaAriaRole, UiaPassword);

    private static string? Filled(string? value) => string.IsNullOrEmpty(value) ? null : value;
    private static string? SelectorName(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var kept = new string(value.ToLowerInvariant().Where(c => c is >= 'a' and <= 'z' or >= '0' and <= '9').Take(15).ToArray());
        return kept.Length > 0 ? kept : null;
    }
    private static string SelectorOf(string type, string? automationId, string? name, int[] runtimeId)
    {
        var hash = 17;
        unchecked { foreach (var part in runtimeId) hash = hash * 31 + part; }
        var label = SelectorName(automationId) ?? SelectorName(name);
        return $"{SelectorPrefixes.GetValueOrDefault(type, "elm")}-{(label is null ? "" : label + "-")}{((uint)hash).ToString("x8", CultureInfo.InvariantCulture)[4..8]}";
    }

    private const int MaxFieldValue = 500;
    private static readonly HashSet<string> ValueFields = ["Edit", "ComboBox", "Spinner", "Slider"];
    // A cut value ends in an ellipsis, so it is not taken for the whole.
    private static string? FieldText(string type, string? value) => value is null || !ValueFields.Contains(type) ? null
        : value.Length > MaxFieldValue ? value[..MaxFieldValue] + "…" : value;

    private static UiaNode ReadNode(IUIAutomationElement element)
    {
        bool Has(int property) => element.GetCachedPropertyValue(property) is true;
        var id = element.CachedControlType - 50000;
        var rect = element.CachedBoundingRectangle;
        var node = new UiaNode { Element = element, Type = id >= 0 && id < ControlTypes.Length ? ControlTypes[id] : $"Unknown({id + 50000})", Name = Filled(element.CachedName),
            AutomationId = Filled(element.CachedAutomationId), ClassName = Filled(element.CachedClassName), IsEnabled = element.CachedIsEnabled != 0, IsOffscreen = element.CachedIsOffscreen != 0,
            X = rect.Left, Y = rect.Top, Width = rect.Right - rect.Left, Height = rect.Bottom - rect.Top };
        if (Has(HasValue) && !Has(UiaPassword)) node.Value = Filled(element.GetCachedPropertyValue(ValueValue) as string);
        if (Has(HasToggle)) node.ToggleState = element.GetCachedPropertyValue(ToggleState) switch { 0 => "off", 1 => "on", 2 => "indeterminate", _ => null };
        if (Has(HasExpand)) node.ExpandState = element.GetCachedPropertyValue(ExpandState) switch { 0 => "collapsed", 1 => "expanded", _ => null };
        // The level is left out: Firefox does not report it.
        if (element.GetCachedPropertyValue(UiaAriaRole) is "heading") node.Heading = true;
        // Only said when true, so an observation does not grow with every row that is not chosen.
        if (Has(HasSelectionItem) && element.GetCachedPropertyValue(IsSelected) is true) node.Selected = true;
        node.IsInvokable = node.ToggleState is not null || node.ExpandState is not null || Has(HasInvoke) || Has(HasSelectionItem);
        if (element.GetCachedPropertyValue(UiaRuntimeId) is int[] runtimeId) node.Selector = node.Slug = SelectorOf(node.Type, node.AutomationId, node.Name, runtimeId);
        return node;
    }

    // The control view below the window root, read in one request. Depth counts from the root; a node at
    // the limit reports hasMoreChildren. The AutomationId count covers every node below the root, like
    // the engine's, so a short read promotes the same ids as a deep one.
    private static (UiaNode Root, List<UiaNode> All) ReadTree(nint hwnd, int depth, int needed = 0)
    {
        var top = Automation.ElementFromHandleBuildCache(hwnd, NodeCache(ScopeSubtree)) ?? throw NotServed("The window has no UIA root.");
        var all = new List<UiaNode>();
        var counts = new Dictionary<string, int>();
        var unnumbered = new HashSet<UiaNode>();
        // The one request already holds the whole subtree, so nodes past the depth are counted from it.
        void Count(IUIAutomationElementArray children)
        {
            for (var i = 0; i < children.Length; i++)
            {
                var child = children.GetElement(i);
                if (Filled(child.CachedAutomationId) is { } id) counts[id] = counts.GetValueOrDefault(id) + 1;
                if (child.GetCachedChildren() is { Length: > 0 } below) Count(below);
            }
        }
        UiaNode Visit(IUIAutomationElement element, int level, int[] place, bool secret)
        {
            if (all.Count >= MaxUiaNodes) throw NotServed("The UIA tree exceeds its node bound.");
            var node = ReadNode(element); all.Add(node);
            // Only here, where every parent is known: the inner box of a password field may not say that it is one.
            secret = secret || element.GetCachedPropertyValue(UiaPassword) is true;
            if (secret) node.Value = null;
            else if (element.GetCachedPropertyValue(HasValue) is true) node.FieldValue = FieldText(node.Type, element.GetCachedPropertyValue(ValueValue) as string);
            // Menu items of older Windows Forms programs have no RuntimeId. Their place below the nearest element
            // that has one names them; Recheck refuses such an id, so every use reads the whole tree again.
            if (element.GetCachedPropertyValue(UiaRuntimeId) is int[] own && own.Length > 0) place = own;
            else { node.Selector = node.Slug = SelectorOf(node.Type, node.AutomationId, node.Name, place); unnumbered.Add(node); }
            if (level > 0 && node.AutomationId is { } named) counts[named] = counts.GetValueOrDefault(named) + 1;
            var children = element.GetCachedChildren();
            var count = children?.Length ?? 0;
            if (count == 0) return node;
            // Below the levels the caller asked for, a very large window is cut short instead of refused.
            if (level >= depth || (level >= needed && all.Count + count > MaxUiaNodes)) { node.HasMoreChildren = true; Count(children!); return node; }
            node.Children = new List<UiaNode>(count);
            for (var i = 0; i < count; i++) node.Children.Add(Visit(children!.GetElement(i), level + 1, [.. place, i], secret));
            return node;
        }
        var root = Visit(top, 0, [], false);
        foreach (var menu in RightClickMenus(hwnd))
            if (Automation.ElementFromHandleBuildCache(menu, NodeCache(ScopeSubtree)) is { } popup) (root.Children ??= []).Add(Visit(popup, 1, [0, (int)menu], false));
        // Those programs also report the items of an open menu as off screen, because they lie outside the menu bar, and
        // never say that the menu is open. It is when a drop-down is on screen that holds every one of its items.
        var dropDowns = root.Children?.Where(node => node.Type == "Menu" && !node.IsOffscreen && node.Width > 0 && node.Height > 0).ToList() ?? [];
        if (dropDowns.Count > 0) foreach (var menu in unnumbered)
        {
            if (menu.Type != "MenuItem" || menu.Children?.Where(node => node.Type == "MenuItem").ToList() is not { Count: > 0 } items) continue;
            if (!items.All(unnumbered.Contains) || !dropDowns.Any(drop => items.All(item => item.Width > 0 && item.Height > 0 && item.X >= drop.X && item.Y >= drop.Y
                && item.X + item.Width <= drop.X + drop.Width && item.Y + item.Height <= drop.Y + drop.Height))) continue;
            menu.ExpandState ??= "expanded";
            foreach (var item in items) item.IsOffscreen = false;
        }
        kept = (hwnd, all);
        foreach (var node in all) if (node.AutomationId is { } single && counts.GetValueOrDefault(single) == 1) node.Selector = single;
        return (root, all);
    }

    // The nodes of the last tree read, for a live second look at one of them without another whole read.
    private static (nint Hwnd, List<UiaNode> All) kept;
    // The kept element with this id as it is now: the same UIA element (RuntimeId), still inside the exact
    // window, with every property read again. Anything less is not served, and the caller reads the tree.
    private static UiaNode Recheck(nint hwnd, uint pid, string id)
    {
        var matches = kept.Hwnd == hwnd ? kept.All.Where(node => node.Selector == id).Take(2).ToList() : [];
        if (matches.Count != 1) throw NotServed("The element id does not name exactly one element of the last tree.");
        var before = matches[0].Element;
        IUIAutomationElement? now;
        try { now = before.BuildUpdatedCache(NodeCache(ScopeElement)); }
        catch (COMException) { throw NotServed("The element is gone."); }
        if (now?.GetCachedPropertyValue(UiaRuntimeId) is not int[] current || before.GetCachedPropertyValue(UiaRuntimeId) is not int[] old || !current.SequenceEqual(old)
            || !FocusBelongs(now, hwnd, pid)) throw NotServed("The element left the window.");
        var node = ReadNode(now);
        node.Selector = id;
        return node;
    }

    private static T Uia<T>(Func<T> read)
    {
        try { return read(); }
        catch (COMException error) when (error.HResult == unchecked((int)0x80040201)) { throw new BridgeException("stale_element", "The element is no longer available. Observe again."); }
        catch (COMException error) { throw NotServed($"UI Automation did not answer (0x{error.HResult:x8})."); }
        catch (InvalidCastException) { throw NotServed("UI Automation returned an unexpected value."); }
    }
    private static void WriteUia(object value)
    {
        var text = JsonSerializer.Serialize(value, UiaJson);
        if (text.Length > MaxUiaReply) throw NotServed("The UIA tree exceeds its reply bound.");
        Console.WriteLine(text);
    }

    private static void InspectTree(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, args.Length == 5 ? 5 : 4);
        var path = args.Length == 5 && args[3] == "path";
        // "8v" leaves out what is off screen: a long web page has thousands of such nodes, too many for one reply.
        var lean = !path && args[3].EndsWith('v');
        int depth = 0, leftOut = 0;
        UiaNode Part(UiaNode node, int levels) => lean ? Lean(Cut(node, levels), ref leftOut) : Cut(node, levels);
        if (!path && (!int.TryParse(lean ? args[3][..^1] : args[3], out depth) || depth is < 0 or > 32)) throw new BridgeException("invalid_arguments", "Tree depth must be 0 through 32.");
        UiaNode? window = null; string? reloadHint = null;
        var root = Uia(() =>
        {
            // The way to an element that is already known: from the last tree when the element itself, asked
            // again now, is still the same one inside this window.
            if (path && kept.Hwnd == hwnd && kept.All.Where(node => node.Slug == args[4] || node.Selector == args[4]).Take(2).ToList() is [{ Selector: { } known } one])
            {
                try { Recheck(hwnd, pid, known); if (PathTo(kept.All[0], one) is { } line) return line; } catch (BridgeException) { }
            }
            // An id is unique in the whole window or it is no id, so a part is cut out of a whole read.
            var (top, all) = ReadTree(hwnd, 32, args.Length == 4 ? depth : 32);
            if (args.Length == 4) { if (depth > 1) reloadHint = ReloadHint(all); return Part(top, depth); }
            window = Copy(top, null);
            var matches = all.Where(node => node.Selector == args[4] || (path && node.Slug == args[4])).Take(2).ToList();
            if (matches.Count == 1) return path ? PathTo(top, matches[0])! : Part(matches[0], depth);
            if (matches.Count == 0 && !all.Any(node => node.HasMoreChildren == true)) throw new BridgeException("element_not_found", "The element is not in this window now.");
            throw NotServed("The element id does not name exactly one element of the window.");
        });
        Guard(hwnd, pid);
        WriteUia(new { hwnd = hwnd.ToString(), pid, window, reloadHint, offscreenLeftOut = leftOut, windows = new[] { new { hwnd = hwnd.ToString(), coordinateSpace = "physical-screen-pixels", elements = new[] { root } } } });
    }
    // A Chromium browser keeps the name of its reload button while a page loads; only the description
    // says that it stops the load now. It is no part of the tree read, so it is asked for on its own.
    private static string? ReloadHint(List<UiaNode> all)
    {
        if (all[0].ClassName?.StartsWith("Chrome_WidgetWin", StringComparison.Ordinal) != true) return null;
        if (all.FirstOrDefault(node => node.Type == "Button" && node.ClassName == "ReloadButton")?.Element is not { } button) return null;
        try
        {
            var now = button.BuildUpdatedCache(UiaCache(ScopeElement, UiaFullDescription, UiaLegacyDescription));
            return Filled(now?.GetCachedPropertyValue(UiaFullDescription) as string) ?? Filled(now?.GetCachedPropertyValue(UiaLegacyDescription) as string);
        }
        catch (COMException) { return null; }
    }
    private static UiaNode Copy(UiaNode node, List<UiaNode>? children) => new()
    {
        Element = node.Element, Selector = node.Selector, Type = node.Type, Name = node.Name, AutomationId = node.AutomationId, ClassName = node.ClassName, Value = node.Value, FieldValue = node.FieldValue,
        ToggleState = node.ToggleState, Selected = node.Selected, ExpandState = node.ExpandState, Heading = node.Heading, IsEnabled = node.IsEnabled, IsOffscreen = node.IsOffscreen, IsInvokable = node.IsInvokable,
        X = node.X, Y = node.Y, Width = node.Width, Height = node.Height, Children = children,
    };
    // One element and what lies below it, down to `depth` levels.
    private static UiaNode Cut(UiaNode node, int depth)
    {
        var below = node.HasMoreChildren == true || node.Children is { Count: > 0 };
        var copy = Copy(node, depth > 0 ? node.Children?.Select(child => Cut(child, depth - 1)).ToList() : null);
        if (below && copy.Children is null) copy.HasMoreChildren = true;
        return copy;
    }
    // Without the nodes that are off screen and have nothing on screen below them; `leftOut` counts them,
    // and each node that stays says how many of them were below it.
    // Pages stay, and one node of each: the caller reads from them whether a page is there and which one.
    private static UiaNode Lean(UiaNode node, ref int leftOut)
    {
        if (node.Children is not { Count: > 0 } children) return node;
        var kept = new List<UiaNode>();
        var here = 0;
        foreach (var child in children)
        {
            Lean(child, ref leftOut);
            if (child.IsOffscreen && child.Type != "Document" && child.HasMoreChildren != true && child.Children is not { Count: > 0 }) { leftOut++; here += 1 + (child.OffscreenLeftOut ?? 0); }
            else kept.Add(child);
        }
        if (kept.Count == 0 && node.Type == "Document") { kept.Add(children[0]); leftOut--; here -= 1 + (children[0].OffscreenLeftOut ?? 0); }
        if (here > 0) node.OffscreenLeftOut = here;
        node.Children = kept.Count > 0 ? kept : null;
        return node;
    }
    // The single line of elements from the window root to one element.
    private static UiaNode? PathTo(UiaNode from, UiaNode target)
    {
        if (ReferenceEquals(from, target)) return Copy(from, null);
        foreach (var child in from.Children ?? []) if (PathTo(child, target) is { } next) return Copy(from, [next]);
        return null;
    }

    // Root bounds and class, for the check that the window did not move during an observation, and on
    // request one element of the last tree as it is now, for the check before an action.
    private static void InspectRoot(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, args.Length == 4 ? 4 : 3);
        var element = args.Length == 4 ? Uia(() => Recheck(hwnd, pid, args[3])) : null;
        var root = Uia(() => Automation.ElementFromHandleBuildCache(hwnd, UiaCache(ScopeElement, UiaBounds, UiaClassName)) ?? throw NotServed("The window has no UIA root."));
        Guard(hwnd, pid);
        WriteUia(new { hwnd = hwnd.ToString(), pid, bounds = root.CachedBoundingRectangle.ToBounds(), className = root.CachedClassName ?? "", element });
    }

    // The focused element, when its first native window lies in the exact target window and process.
    private static void FocusedElement(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, 3);
        var node = Uia(() =>
        {
            var focused = Automation.GetFocusedElementBuildCache(NodeCache(ScopeElement));
            return focused is not null && FocusBelongs(focused, hwnd, pid) ? ReadNode(focused) : null;
        });
        Guard(hwnd, pid);
        WriteUia(new { hwnd = hwnd.ToString(), pid, hasFocus = node is not null, element = node, treeSelector = node is null ? null : KeptSelector(hwnd, node) });
    }
    // The id the last tree gave this same control, by UI Automation's own identity. Bounds cannot show
    // that while a menu slides open: they differ between two reads.
    private static string? KeptSelector(nint hwnd, UiaNode node)
    {
        if (kept.All is null || kept.Hwnd != hwnd || node.Element?.GetCachedPropertyValue(UiaRuntimeId) is not int[] identity) return null;
        var same = kept.All.Where(item => item.Slug == node.Slug && item.Element?.GetCachedPropertyValue(UiaRuntimeId) is int[] other && other.SequenceEqual(identity)).Take(2).ToList();
        return same.Count == 1 ? same[0].Selector : null;
    }
    private static bool FocusBelongs(IUIAutomationElement focused, nint hwnd, uint pid)
    {
        var walker = Automation.RawViewWalker;
        var current = focused;
        // A Store app draws its controls in its own process, inside a CoreWindow that is a child of the
        // frame window TRACE was given. Only that exact nesting lets another process hold the focus.
        var framed = ClassName(hwnd) == "ApplicationFrameWindow";
        uint content = 0;
        for (var level = 0; level < 40; level++)
        {
            var owner = current.CurrentProcessId;
            if (owner != 0 && owner != pid)
            {
                if (!framed || content != 0 && (uint)owner != content) return false;
                content = (uint)owner;
            }
            var native = current.CurrentNativeWindowHandle;
            if (native != 0)
            {
                var top = GetAncestor(native, 2 /* GA_ROOT */);
                if (GetWindowThreadProcessId(native, out var nativePid) == 0 || top == 0 || GetWindowThreadProcessId(top, out var topPid) == 0)
                    throw NotServed("The focused element's window is no longer available.");
                if (top != hwnd || topPid != pid) return false;
                return content == 0 ? nativePid == pid : nativePid == content && ClassName(native) == "Windows.UI.Core.CoreWindow";
            }
            if (walker.GetParentElement(current) is not { } parent) return false;
            current = parent;
        }
        throw NotServed("Focus ownership could not be verified within 40 ancestors.");
    }

    // Invokes the one enabled element that still carries the observed id, control type and name. The
    // first pattern the element offers is used, in the engine's order, and only that one: a failed call
    // may already have had an effect, so nothing else is tried after it.
    private static void InvokeElement(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, 6);
        var (pattern, call) = Uia<(string, Action)>(() =>
        {
            var match = Exact(hwnd, pid, args);
            RefuseUnheard(match.Element);
            object? Pattern(int id) => match.Element.GetCurrentPattern(id);
            if (Pattern(10000) is IUIAutomationInvokePattern invoke) return FormsClick(match.Element, pid) is Action posted ? ("PostedClick", posted) : ("InvokePattern", invoke.Invoke);
            if (Pattern(10015) is IUIAutomationTogglePattern toggle) return ("TogglePattern", toggle.Toggle);
            if (Pattern(10010) is IUIAutomationSelectionItemPattern choice) return ("SelectionItemPattern", choice.Select);
            if (Pattern(10005) is IUIAutomationExpandCollapsePattern expand) return ("ExpandCollapsePattern", expand.Expand);
            throw NotServed("The element offers no direct invoke pattern.");
        });
        GuardEnabled(hwnd, pid);
        try { call(); }
        catch (Exception error) { throw new BridgeException("invoke_failed", $"The application returned 0x{error.HResult:x8} for {pattern}; the effect is unknown."); }
        Write(new { hwnd = hwnd.ToString(), pid, elementId = args[3], pattern, requestedAction = "auto",
            performedAction = pattern switch { "InvokePattern" or "PostedClick" => "invoke", "TogglePattern" => "toggle", "SelectionItemPattern" => "select", _ => "expand" } });
    }

    // A Windows Forms item answers Invoke only when its own work is done: one that opens a dialog held
    // the bridge, and every read after it, until the dialog was closed. Its click is posted instead, which
    // waits for nothing and leaves the pointer alone. Null: not such an item, or its window is covered,
    // blocked by a dialog, or a classic menu bar (outside the client area, where a posted click does nothing).
    private static Action? FormsClick(IUIAutomationElement element, uint pid)
    {
        const int FrameworkId = 30024, NativeWindowHandle = 30020, BoundingRectangle = 30001, Enabled = 30010;
        const uint BmClick = 0xF5, MouseMove = 0x200, LeftDown = 0x201, LeftUp = 0x202;
        if (element.GetCurrentPropertyValue(FrameworkId) is not ("WinForm" or "" or null) || element.GetCurrentPropertyValue(Enabled) is not true) return null;
        if (element.GetCurrentPropertyValue(BoundingRectangle) is not double[] { Length: 4 } box) return null;
        var middle = new Point { X = (int)(box[0] + box[2] / 2), Y = (int)(box[1] + box[3] / 2) };
        nint own = element.GetCurrentPropertyValue(NativeWindowHandle) is int handle ? handle : 0;
        var target = own != 0 ? own : WindowFromPoint(middle);
        var name = new char[256];
        var kind = target == 0 ? "" : new string(name, 0, GetClassName(target, name, name.Length));
        if (!kind.StartsWith("WindowsForms", StringComparison.Ordinal)) return null;
        GetWindowThreadProcessId(target, out var owner);
        if (owner != pid || !IsWindowEnabled(target) || !IsWindowEnabled(GetAncestor(target, 2 /* GA_ROOT */))) return null;
        void Post(uint message, nint wide, nint place)
        {
            if (!PostMessage(target, message, wide, place)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
        if (own != 0 && kind.Contains(".BUTTON.", StringComparison.OrdinalIgnoreCase)) return () => Post(BmClick, 0, 0);
        // The place stays in this process's pixels: Windows turns posted mouse messages into those of a
        // program it draws enlarged. Turned here as well, the click hit the menu item above.
        if (WindowFromPoint(middle) != target || !ScreenToClient(target, ref middle) || !GetClientRect(target, out var inside)) return null;
        if (middle.X < 0 || middle.Y < 0 || middle.X >= inside.Right || middle.Y >= inside.Bottom) return null;
        nint at = (middle.Y << 16) | (middle.X & 0xFFFF);
        return () => { Post(MouseMove, 0, at); Post(LeftDown, 1, at); Post(LeftUp, 0, at); };
    }

    // Gives the keyboard focus to one observed text field without the pointer, so a field that another
    // window covers can still be typed into. The read after the action shows where the focus went.
    private static void FocusElement(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, 6);
        var element = Uia(() => Exact(hwnd, pid, args).Element);
        GuardEnabled(hwnd, pid);
        if (GetForegroundWindow() != hwnd) throw new BridgeException("foreground_not_target", "The target must be in front before its field takes the focus.");
        try { element.SetFocus(); }
        catch (Exception error) { throw new BridgeException("focus_failed", $"The application returned 0x{error.HResult:x8} for SetFocus; the effect is unknown."); }
        Write(new { hwnd = hwnd.ToString(), pid, elementId = args[3], performed = true, operation = "setfocus" });
    }

    // Firefox marks a row of a web page's <select> list through UI Automation but never sends the page its
    // change event, and a click on the row that is marked then sends none either. Such a row needs the
    // pointer. A row the page built itself does hear it. UI Automation shows both alike (role, states, patterns);
    // only the tag in Firefox's IAccessible2 attributes tells them apart, and a row without a known tag is refused.
    // Radio buttons and the list of a combo box are left alone.
    private static void RefuseUnheard(IUIAutomationElement element)
    {
        const int ControlType = 30003, FrameworkId = 30024, AriaRole = 30101, ListItem = 50007, TreeItem = 50024, ComboBox = 50003;
        // No row of a page's tree is heard, whichever tag it has: Firefox takes the call and nothing happens.
        if (element.GetCurrentPropertyValue(ControlType) is TreeItem && element.GetCurrentPropertyValue(FrameworkId) is "Gecko" && element.GetCurrentPropertyValue(AriaRole) is "treeitem") throw Unheard();
        if (element.GetCurrentPropertyValue(ControlType) is not ListItem || element.GetCurrentPropertyValue(FrameworkId) is not "Gecko" || element.GetCurrentPropertyValue(AriaRole) is not "option") return;
        var walker = Automation.RawViewWalker;
        IUIAutomationElement? above = element;
        for (var i = 0; i < 3 && (above = walker.GetParentElement(above)) is not null; i++) if (above.GetCurrentPropertyValue(ControlType) is ComboBox) return;
        if (GeckoTag(element) is { } tag && tag != "option") return;
        throw Unheard();
    }
    private static BridgeException Unheard() => new("page_not_told", "In Firefox a page may not notice a row picked this way, so nothing was done. Click the row instead (scroll_into_view first if it is off screen).");

    // The HTML tag behind a Firefox control, or null when it cannot be told. The last number of its UIA runtime id
    // is its MSAA child id. Firefox registers the proxy for IAccessible2 when it is installed.
    private static string? GeckoTag(IUIAutomationElement element)
    {
        const int RuntimeId = 30000;
        try
        {
            if (element.GetCurrentPropertyValue(RuntimeId) is not int[] { Length: 4 } id || id[0] != 42) return null;
            if (AccessibleObjectFromEvent(id[1], ObjidClient, id[3], out var found, out var child) != 0 || found is not IAccessibleServices services || child is not (null or 0)) return null;
            var service = typeof(IAccessible2).GUID;
            // The first question to a page can come back empty; the second one is answered.
            for (var i = 0; i < 2; i++)
                if (services.QueryService(ref service, ref service, out var described) == 0 && described is IAccessible2 item && item.Attributes(out var text) == 0 && text is not null
                    && text.Split(';').FirstOrDefault(part => part.StartsWith("tag:", StringComparison.Ordinal)) is { } tag) return tag[4..].ToLowerInvariant();
        }
        catch (Exception) { }
        return null;
    }
    private const int ObjidClient = -4;
    [DllImport("oleacc.dll")]
    private static extern int AccessibleObjectFromEvent(nint hwnd, int objectId, int childId, [MarshalAs(UnmanagedType.IUnknown)] out object? accessible, [MarshalAs(UnmanagedType.Struct)] out object? child);
    [ComImport, Guid("6d5140c1-7436-11ce-8034-00aa006009fa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAccessibleServices { [PreserveSig] int QueryService(ref Guid service, ref Guid wanted, [MarshalAs(UnmanagedType.IUnknown)] out object? found); }
    // IDispatch (4), IAccessible (21) and the first 17 of IAccessible2 stand before the one that is used.
    [ComImport, Guid("e89f726e-c4f4-4c19-bb19-b647d7fa8478"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAccessible2
    {
        void D1(); void D2(); void D3(); void D4();
        void A1(); void A2(); void A3(); void A4(); void A5(); void A6(); void A7(); void A8(); void A9(); void A10(); void A11(); void A12(); void A13(); void A14(); void A15(); void A16(); void A17(); void A18(); void A19(); void A20(); void A21();
        void B1(); void B2(); void B3(); void B4(); void B5(); void B6(); void B7(); void B8(); void B9(); void B10(); void B11(); void B12(); void B13(); void B14(); void B15(); void B16(); void B17();
        [PreserveSig] int Attributes([MarshalAs(UnmanagedType.BStr)] out string? attributes);
    }

    // Selects one observed item without opening it, or lets it scroll itself into view. No pointer.
    private static void SelectOrReveal(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, 6);
        var select = args[0] == "select";
        IUIAutomationSelectionItemPattern? item = null;
        IUIAutomationElement? source = null;
        var call = Uia<Action>(() =>
        {
            var element = source = Exact(hwnd, pid, args).Element;
            if (select) RefuseUnheard(element);
            if (select) return (item = element.GetCurrentPattern(10010) as IUIAutomationSelectionItemPattern) is { } choice ? choice.Select : throw NotServed("The element cannot be selected.");
            return element.GetCurrentPattern(10017) is IUIAutomationScrollItemPattern scroll ? scroll.ScrollIntoView : throw NotServed("The element cannot scroll into view.");
        });
        GuardEnabled(hwnd, pid);
        try { call(); }
        catch (Exception error) { throw new BridgeException("invoke_failed", $"The application returned 0x{error.HResult:x8} for {args[0]}; the effect is unknown."); }
        bool? selected = null;
        try { if (item is not null) selected = item.CurrentIsSelected != 0; } catch (Exception) { }
        Write(new { hwnd = hwnd.ToString(), pid, elementId = args[3], performed = true, operation = args[0], selected,
            keysReach = item is null ? null : KeysReach(hwnd, (IUIAutomationElement)source!, Holder(item)) });
    }

    // Finds one item of a list by its exact name, also one a virtual list has not built yet, brings it into
    // view and on request selects it. [6] the name, [7] show or select. No pointer; nothing is opened.
    private static void FindItem(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, 8);
        if (args[6].Length is 0 or > 1024 || args[6].Contains('\0') || args[7] is not ("show" or "select")) throw new BridgeException("invalid_arguments", "The item name or the operation exceeds its bound.");
        var web = false;
        var item = Uia(() =>
        {
            var holder = Exact(hwnd, pid, args).Element;
            if (holder.GetCurrentPattern(10019) is not IUIAutomationItemContainerPattern list) { web = true; return WebItem(holder, args[6]); }
            var found = list.FindItemByProperty(null, UiaName, args[6]) ?? throw new BridgeException("item_not_found", "The list holds no item with exactly this name.");
            if (list.FindItemByProperty(found, UiaName, args[6]) is not null) throw new BridgeException("item_ambiguous", "The list holds this name more than once.");
            return found;
        });
        GuardEnabled(hwnd, pid);
        IUIAutomationSelectionItemPattern? choice = null;
        UiaNode node;
        var click = false;
        try
        {
            // An item outside the built part offers only Realize; its other patterns exist after it.
            if (item.GetCurrentPattern(10020) is IUIAutomationVirtualizedItemPattern far) far.Realize();
            (item.GetCurrentPattern(10017) as IUIAutomationScrollItemPattern)?.ScrollIntoView();
            // A row the page would not hear of is only shown; the answer says that it needs the click.
            if (args[7] == "select") try { RefuseUnheard(item); } catch (BridgeException) { click = true; }
            if (args[7] == "select" && !click) { choice = item.GetCurrentPattern(10010) as IUIAutomationSelectionItemPattern; choice?.Select(); }
            // A browser scrolls and selects a moment after the call; what it says before that is the old state.
            for (var i = 0; web && i < 20 && (item.GetCurrentPropertyValue(UiaOffscreen) is true || choice is not null && choice.CurrentIsSelected == 0); i++) Thread.Sleep(10);
            node = ReadNode(item.BuildUpdatedCache(NodeCache(ScopeElement)) ?? throw new InvalidOperationException());
        }
        catch (Exception error) { throw new BridgeException("invoke_failed", $"The application returned 0x{error.HResult:x8} for the item; the effect is unknown."); }
        bool? selected = null;
        try { if (choice is not null) selected = choice.CurrentIsSelected != 0; } catch (Exception) { }
        if (args[7] == "select" && choice is null) selected = false;
        Write(new { hwnd = hwnd.ToString(), pid, elementId = args[3], pattern = "ItemContainerPattern", performed = true, operation = "finditem",
            keysReach = choice is null ? null : KeysReach(hwnd, item, Holder(choice)), item = new { name = node.Name, controlType = node.Type, offscreen = node.IsOffscreen, selected, needsClick = click ? true : (bool?)null } });
    }

    // The lists of a web page look nothing up, but every row the page has built is in the tree, also one out of
    // view. Only for browsers: elsewhere a list may hold rows that are not in the tree, and a missing or a second
    // one would go unnoticed.
    private static IUIAutomationElement WebItem(IUIAutomationElement holder, string name)
    {
        const int FrameworkId = 30024, ExpandCollapse = 30070, ListItem = 50007, TabItem = 50019, TreeItem = 50024, DataItem = 50029, Hyperlink = 50005;
        if (holder.GetCurrentPropertyValue(FrameworkId) is not ("Gecko" or "Chrome")) throw NotServed("The element cannot look up its items.");
        var same = holder.FindAllBuildCache(ScopeDescendants, Automation.CreatePropertyCondition(UiaName, name), NodeCache(ScopeElement));
        List<IUIAutomationElement> rows = [], links = [];
        for (var i = 0; i < (same?.Length ?? 0); i++)
        {
            var one = same!.GetElement(i);
            if (one.CachedControlType is ListItem or TabItem or TreeItem or DataItem) rows.Add(one);
            else if (one.CachedControlType is Hyperlink) links.Add(one);
        }
        // The rows of a plain list of links have no name of their own; the link in them has it.
        if (rows.Count == 0) rows = links;
        if (rows.Count > 1) throw new BridgeException("item_ambiguous", "The list holds this name more than once.");
        if (rows.Count == 1) return rows[0];
        throw new BridgeException("item_not_found", holder.GetCurrentPropertyValue(ExpandCollapse) is 0 ? "The list is closed and shows no items. Expand it first."
            : "The page's list holds no item with exactly this name now. Some pages build further rows only while scrolling.");
    }

    private static IUIAutomationElement? Holder(IUIAutomationSelectionItemPattern choice)
    {
        try { return choice.CurrentSelectionContainer; } catch (Exception) { return null; }
    }

    // Selecting an item does not always bring the keyboard along: a WPF DataGrid leaves the focus in another
    // control, and a key after it would act there. So the item gets the focus when it does not have it yet, and
    // the answer says where a key goes now: "item", "list" (its container itself), "elsewhere", or null if unread.
    private static string? KeysReach(nint hwnd, IUIAutomationElement item, IUIAutomationElement? holder)
    {
        try
        {
            var place = FocusPlace(item, holder);
            if (place != "elsewhere" || GetForegroundWindow() != hwnd) return place;
            const int focusable = 30009, gridCell = 30029; // UIA_IsKeyboardFocusable, UIA_IsGridItemPatternAvailable
            // An item that says it takes no focus is asked last: waiting for it first cost 40 ms in every WPF grid.
            var takes = item.BuildUpdatedCache(UiaCache(ScopeElement, focusable))?.GetCachedPropertyValue(focusable) is true;
            if (takes)
            {
                try { item.SetFocus(); } catch (Exception) { }
                place = FocusSoon(item, holder);
                if (place != "elsewhere" || GetForegroundWindow() != hwnd) return place;
            }
            // The row of a grid often takes no focus itself, its cells do. Only a cell: a button in the row
            // would be pressed by the next Enter or Space.
            var cell = Automation.CreateAndCondition(Automation.CreatePropertyCondition(focusable, true), Automation.CreatePropertyCondition(gridCell, true));
            if (item.FindAllBuildCache(2, cell, NodeCache(ScopeElement)) is { Length: > 0 } cells)
            {
                try { cells.GetElement(0).SetFocus(); } catch (Exception) { }
                place = FocusSoon(item, holder);
            }
            if (takes || place != "elsewhere" || GetForegroundWindow() != hwnd) return place;
            try { item.SetFocus(); } catch (Exception) { }
            return FocusSoon(item, holder);
        }
        catch (Exception) { return null; }
    }

    private static string FocusSoon(IUIAutomationElement item, IUIAutomationElement? holder)
    {
        var place = FocusPlace(item, holder);
        for (var i = 0; i < 4 && place == "elsewhere"; i++) { Thread.Sleep(10); place = FocusPlace(item, holder); }
        return place;
    }

    private static string FocusPlace(IUIAutomationElement item, IUIAutomationElement? holder)
    {
        var walker = Automation.RawViewWalker;
        var current = Automation.GetFocusedElementBuildCache(NodeCache(ScopeElement));
        if (current is not null && holder is not null && Automation.CompareElements(current, holder) != 0) return "list";
        for (var depth = 0; current is not null && depth < 12; depth++, current = walker.GetParentElement(current))
            if (Automation.CompareElements(current, item) != 0) return "item";
        return "elsewhere";
    }

    // Whether the text lies in view inside its control. A browser works out the places of text only once it is
    // asked, so an empty first answer is asked again for a moment; text out of view stays empty or outside.
    private static bool Shown(IUIAutomationTextRange range, IUIAutomationElement control)
    {
        if (control.BuildUpdatedCache(UiaCache(ScopeElement, UiaBounds))?.GetCachedPropertyValueEx(UiaBounds, 1) is not double[] { Length: 4 } box) return false;
        for (var i = 0; i < 10; i++)
        {
            if (i > 0) Thread.Sleep(10);
            if (range.GetBoundingRectangles() is not { Length: >= 4 } at) continue;
            return at[0] >= box[0] - 1 && at[1] >= box[1] - 1 && at[0] < box[0] + box[2] && at[1] + at[3] <= box[1] + box[3] + 1;
        }
        return false;
    }

    private static IUIAutomationElement? FocusableAround(IUIAutomationElement element)
    {
        const int focusable = 30009; // UIA_IsKeyboardFocusablePropertyId
        var walker = Automation.RawViewWalker;
        IUIAutomationElement? current = element;
        for (var depth = 0; current is not null && depth < 64; depth++, current = walker.GetParentElement(current))
            if (current.BuildUpdatedCache(UiaCache(ScopeElement, focusable))?.GetCachedPropertyValueEx(focusable, 1) is true) return current;
        return null;
    }

    // Selects text by its words in one observed control: [6] the text, [7] which match from 1, or 0 when it
    // must occur exactly once. The control takes the focus first, so a key after it acts on the selection.
    private static void SelectText(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, 8);
        if (args[6].Length is 0 or > 1024 || args[6].Contains('\0') || !int.TryParse(args[7], out var wanted) || wanted is < 0 or > 100) throw new BridgeException("invalid_arguments", "The text or its number exceeds its bound.");
        var (element, pattern, range) = Uia(() =>
        {
            var found = Exact(hwnd, pid, args).Element;
            if (found.BuildUpdatedCache(UiaCache(ScopeElement, UiaPassword))?.GetCachedPropertyValueEx(UiaPassword, 1) is not false) throw NotServed("A password field is never read.");
            if (found.GetCurrentPattern(10014) is not IUIAutomationTextPattern text || text.SupportedTextSelection == 0) throw NotServed("The element offers no text selection.");
            var rest = text.DocumentRange;
            IUIAutomationTextRange? match = null;
            for (var number = 1; number <= Math.Max(wanted, 2); number++)
            {
                if (rest.FindText(args[6], 0, 0) is not { } next)
                {
                    if (wanted == 0 && number == 2) break;
                    throw new BridgeException("text_not_found", number == 1 ? "The control does not hold this text." : $"The control holds this text only {number - 1} times.");
                }
                if (wanted == 0 && number == 2) throw new BridgeException("text_ambiguous", "The text occurs more than once: name the occurrence, or give more words.");
                match = next;
                if (number == wanted) break;
                rest.MoveEndpointByRange(0, next, 1); // Start of the rest = end of this match.
            }
            return (found, text, match!);
        });
        GuardEnabled(hwnd, pid);
        if (GetForegroundWindow() != hwnd) throw new BridgeException("foreground_not_target", "The target must be in front before its text is selected.");
        // Plain text on a page takes no focus. The nearest control around it that does (the page) gets it: left in a
        // field, the focus would keep the field's own selection, and a key after this would act on the field.
        IUIAutomationElement? around = null;
        try { around = Uia(() => FocusableAround(element)); around?.SetFocus(); } catch (Exception) { }
        try { range.Select(); }
        catch (Exception error) { throw new BridgeException("select_failed", $"The application returned 0x{error.HResult:x8} for the text selection; the effect is unknown."); }
        try { if (!Shown(range, around ?? element)) range.ScrollIntoView(1); } catch (Exception) { }
        // Null when it cannot be read back. Some applications apply a selection a moment later, and a browser
        // keeps it on the page: the text element itself then answers with nothing or an empty selection.
        IUIAutomationTextPattern? outer = null;
        try { outer = around?.GetCurrentPattern(10014) as IUIAutomationTextPattern; } catch (Exception) { }
        bool? matches = null;
        for (var i = 0; i < 10 && matches != true; i++)
        {
            if (i > 0) Thread.Sleep(10);
            foreach (var holder in new[] { pattern, outer })
                try { if (matches != true && holder?.GetSelection() is { Length: > 0 } now) matches = now.GetElement(0).GetText(1100) == args[6]; } catch (Exception) { }
        }
        Write(new { hwnd = hwnd.ToString(), pid, elementId = args[3], pattern = "TextPattern", performed = true, operation = "selecttext", selectionMatches = matches });
    }

    // Writes one value through ValuePattern. A control without it, or a read-only one, is left to the
    // engine, which knows more patterns and gives its own refusal. The reply never repeats the value.
    private static void SetElementValue(string[] args)
    {
        var (hwnd, pid) = UiaTarget(args, 7);
        if (args[6].Length > 8192 || args[6].Contains('\0')) throw new BridgeException("invalid_arguments", "The value exceeds its bound.");
        var pattern = Uia(() => Exact(hwnd, pid, args).Element.GetCurrentPattern(10002) is IUIAutomationValuePattern { CurrentIsReadOnly: 0 } writable
            ? writable : throw NotServed("The element offers no writable value."));
        GuardEnabled(hwnd, pid);
        try { pattern.SetValue(args[6]); }
        catch (Exception error) { throw new BridgeException("set_value_failed", $"The application returned 0x{error.HResult:x8} for ValuePattern; the effect is unknown."); }
        // Null when it cannot be read back (a password field): the write itself was accepted.
        bool? matches = null;
        try { if (pattern.CurrentValue is { } now) matches = now.ReplaceLineEndings("\n") == args[6].ReplaceLineEndings("\n"); } catch (Exception) { }
        Write(new { hwnd = hwnd.ToString(), pid, elementId = args[3], pattern = "ValuePattern", performed = true, operation = "value", valueMatches = matches });
    }

    // Usage: at <HWND> <PID> <x> <y> [<x> <y>]... (1-32 physical screen points). Read-only: the control UI
    // Automation finds on top at each point. A tree cannot tell that: a menu drawn inside the window lies
    // over buttons that stay in the tree with their bounds. The key is the control's identity.
    private static void ElementsAt(string[] args)
    {
        if (args.Length is < 5 or > 67 || args.Length % 2 == 0) throw new BridgeException("invalid_arguments", "Usage: at <HWND> <PID> <x> <y> [<x> <y>]... with one to 32 points.");
        var points = new List<Point>();
        for (var i = 3; i < args.Length; i += 2)
        {
            if (!int.TryParse(args[i], out var x) || !int.TryParse(args[i + 1], out var y)) throw new BridgeException("invalid_arguments", "Points must be integer physical screen coordinates.");
            points.Add(new Point { X = x, Y = y });
        }
        SetProcessDpiAwarenessContext(new nint(-4));
        var (hwnd, pid) = UiaTarget(args, args.Length);
        var request = UiaCache(ScopeElement, UiaRuntimeId, UiaControlType, UiaName);
        var found = Uia(() => points.Select(point =>
        {
            var element = Automation.ElementFromPointBuildCache(point, request);
            if (element is null) return (object)new { x = point.X, y = point.Y };
            // A Windows Forms right-click menu has no runtime id: its type is told, without a key it is nobody's identity.
            var runtimeId = element.GetCachedPropertyValue(UiaRuntimeId) as int[];
            var type = element.CachedControlType - 50000;
            var name = element.CachedName ?? "";
            return new { x = point.X, y = point.Y, key = runtimeId is null ? "" : string.Join('.', runtimeId), type = type >= 0 && type < ControlTypes.Length ? ControlTypes[type] : "Unknown", name = name.Length > 120 ? name[..120] : name };
        }).ToList());
        Guard(hwnd, pid);
        WriteUia(new { hwnd = hwnd.ToString(), pid, method = "uia-element-from-point", points = found });
    }

    // The one enabled element args name: id [3], control type [4] and name [5] as observed.
    private static UiaNode Exact(nint hwnd, uint pid, string[] args)
    {
        UiaNode? match = null;
        try { match = Recheck(hwnd, pid, args[3]); } catch (BridgeException) { }
        if (match is not null && (match.Type != args[4] || (match.Name ?? "") != args[5])) match = null;
        match ??= FindExact();
        if (!match.IsEnabled) throw new BridgeException("stale_element", "Element changed since observation. Observe again.");
        return match;
        UiaNode FindExact()
        {
            var type = Array.IndexOf(ControlTypes, args[4]);
            var top = Automation.ElementFromHandleBuildCache(hwnd, UiaCache(ScopeElement, UiaBounds)) ?? throw NotServed("The window has no UIA root.");
            IUIAutomationCondition Equal(int property, object value) => Automation.CreatePropertyCondition(property, value);
            var found = type < 0 ? null : top.FindAllBuildCache(ScopeDescendants, Automation.CreateAndCondition(Equal(UiaControlType, 50000 + type), Equal(UiaName, args[5])), NodeCache(ScopeElement));
            var matches = new List<UiaNode>();
            for (var i = 0; i < (found?.Length ?? 0); i++)
            {
                var item = ReadNode(found!.GetElement(i));
                if ((item.Selector == args[3] || item.AutomationId == args[3]) && item.Type == args[4] && (item.Name ?? "") == args[5]) matches.Add(item);
            }
            if (matches.Count != 1) throw NotServed("The element id does not name exactly one element.");
            var match = matches[0];
            // An AutomationId is an id only while no other element in the window carries it.
            if (match.Selector != args[3] && top.FindAllBuildCache(ScopeDescendants, Equal(UiaAutomationId, args[3]), UiaCache(ScopeElement, UiaAutomationId))?.Length != 1)
                throw NotServed("The element id does not name exactly one element.");
            return match;
        }
    }

    // The bounded text and selection of the one element that still has the observed AutomationId, control
    // type, class and exact bounds. Its identity is read again after the text, so a control that moved or
    // was replaced meanwhile is refused. A password field, or one that does not say, is never read.
    private static (object Document, object Selection) ReadText(nint hwnd, uint pid, string automationId, string controlType, string className, double[] bounds)
    {
        var type = Array.IndexOf(ControlTypes, controlType);
        if (type < 0) throw NotServed("Unknown control type.");
        var top = Automation.ElementFromHandleBuildCache(hwnd, UiaCache(ScopeElement, UiaProcessId)) ?? throw NotServed("The window has no UIA root.");
        if (top.GetCachedPropertyValue(UiaProcessId) is not int owner || owner != pid) throw new BridgeException("window_identity_changed", "UIA root belongs to another process.");
        var cache = UiaCache(ScopeElement, UiaRuntimeId, UiaProcessId, UiaBounds, UiaControlType, UiaAutomationId, UiaClassName, UiaPassword);
        bool Same(IUIAutomationElement element)
        {
            var rect = element.CachedBoundingRectangle;
            return element.CachedAutomationId == automationId && element.CachedControlType == 50000 + type && (element.CachedClassName ?? "") == className
                && rect.Left == bounds[0] && rect.Top == bounds[1] && rect.Right - rect.Left == bounds[2] && rect.Bottom - rect.Top == bounds[3]
                && element.GetCachedPropertyValue(UiaProcessId) is int process && (process == pid || FocusBelongs(element, hwnd, pid));
        }
        // The element of the last tree is looked at again first; only without exactly one is the window searched.
        IUIAutomationElement? found = null;
        var earlier = kept.Hwnd == hwnd ? kept.All.Where(node => node.AutomationId == automationId && node.Type == controlType).ToList() : [];
        if (earlier.Count == 1)
        {
            try { if (earlier[0].Element.BuildUpdatedCache(cache) is { } now && Same(now) && FocusBelongs(now, hwnd, pid)) found = now; }
            catch (COMException) { }
        }
        var condition = Automation.CreateAndCondition(Automation.CreatePropertyCondition(UiaAutomationId, automationId), Automation.CreatePropertyCondition(UiaControlType, 50000 + type));
        var candidates = found is not null ? null : top.FindAllBuildCache(ScopeSubtree, condition, cache);
        for (var i = 0; i < (candidates?.Length ?? 0); i++)
        {
            var candidate = candidates!.GetElement(i);
            if (!Same(candidate)) continue;
            if (found is not null) throw new BridgeException("ambiguous_element", "Observed document identity is not unique.");
            found = candidate;
        }
        if (found is null) throw new BridgeException("stale_element", "Document identity was not found in the current window.");
        var runtime = found.GetCachedPropertyValue(UiaRuntimeId) as int[] ?? throw NotServed("The document has no runtime id.");
        static object Unavailable(string reason) => new { available = false, reason };
        object document, selection;
        if (found.GetCachedPropertyValueEx(UiaPassword, 1) is not false) document = selection = Unavailable("password_or_unknown");
        else if (found.GetCurrentPattern(10014) is not IUIAutomationTextPattern text) document = selection = Unavailable("text_pattern_unavailable");
        else
        {
            var content = BoundedText(text.DocumentRange.GetText, 4096);
            document = new { available = true, text = content.text, truncated = content.truncated };
            if (text.SupportedTextSelection == 0) selection = Unavailable("selection_unavailable");
            else
            {
                var ranges = text.GetSelection();
                var length = ranges?.Length ?? 0;
                selection = new { available = true, ranges = Enumerable.Range(0, Math.Min(length, 4)).Select(index => {
                    var bounded = BoundedText(ranges!.GetElement(index).GetText, 1024); return new { text = bounded.text, truncated = bounded.truncated };
                }).ToArray(), truncated = length > 4 };
            }
        }
        var again = found.BuildUpdatedCache(cache);
        if (again is null || !Same(again) || again.GetCachedPropertyValue(UiaRuntimeId) is not int[] current || !current.SequenceEqual(runtime))
            throw new BridgeException("stale_element", "Document changed while reading.");
        return (document, selection);
    }

    private static void UiaSelfTest()
    {
        if (SelectorOf("Button", "num1Button", "One", [42, 7]) != "btn-num1button-" + ((uint)((17 * 31 + 42) * 31 + 7)).ToString("x8", CultureInfo.InvariantCulture)[4..8]
            || SelectorOf("Text", null, "Zwei Wörter und noch mehr", []) != "lbl-zweiwrterundnoc-0011" || SelectorOf("Custom", " ", "漢", []) != "elm-0011")
            throw new BridgeException("selftest_failed", "The UIA selector rule failed.");
    }

    // Interface slots up to the last used member, in the order of UIAutomationClient.h.
    [ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomation
    {
        int CompareElements(IUIAutomationElement first, IUIAutomationElement second); void CompareRuntimeIds(); void GetRootElement(); void ElementFromHandle(); void ElementFromPoint(); void GetFocusedElement(); void GetRootElementBuildCache();
        IUIAutomationElement? ElementFromHandleBuildCache(nint hwnd, IUIAutomationCacheRequest request);
        IUIAutomationElement? ElementFromPointBuildCache(Point point, IUIAutomationCacheRequest request);
        IUIAutomationElement? GetFocusedElementBuildCache(IUIAutomationCacheRequest request);
        void CreateTreeWalker(); void ControlViewWalker(); void ContentViewWalker();
        IUIAutomationTreeWalker RawViewWalker { get; }
        void RawViewCondition(); void ControlViewCondition(); void ContentViewCondition();
        IUIAutomationCacheRequest CreateCacheRequest();
        void CreateTrueCondition(); void CreateFalseCondition();
        IUIAutomationCondition CreatePropertyCondition(int property, [MarshalAs(UnmanagedType.Struct)] object value);
        void CreatePropertyConditionEx();
        IUIAutomationCondition CreateAndCondition(IUIAutomationCondition first, IUIAutomationCondition second);
        void CreateAndConditionFromArray(); void CreateAndConditionFromNativeArray();
        void CreateOrCondition(); void CreateOrConditionFromArray(); void CreateOrConditionFromNativeArray();
        IUIAutomationCondition CreateNotCondition(IUIAutomationCondition condition);
    }
    [ComImport, Guid("352ffba8-0973-437c-a61f-f64cafd81df9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationCondition;
    [ComImport, Guid("4042c624-389c-4afc-a630-9df854a541fc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationTreeWalker { IUIAutomationElement? GetParentElement(IUIAutomationElement element); }
    [ComImport, Guid("14314595-b4bc-4055-95f2-58f2e42c9855"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationElementArray { int Length { get; } IUIAutomationElement GetElement(int index); }
    [ComImport, Guid("b32a92b5-bc25-4078-9c08-d7ee95c48e03"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationCacheRequest { void AddProperty(int property); void AddPattern(int pattern); void Clone(); int TreeScope { get; set; } }
    [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationElement
    {
        void SetFocus(); void GetRuntimeId(); void FindFirst(); void FindAll(); void FindFirstBuildCache();
        IUIAutomationElementArray? FindAllBuildCache(int scope, IUIAutomationCondition condition, IUIAutomationCacheRequest request);
        IUIAutomationElement? BuildUpdatedCache(IUIAutomationCacheRequest request); [return: MarshalAs(UnmanagedType.Struct)] object? GetCurrentPropertyValue(int propertyId); void GetCurrentPropertyValueEx();
        [return: MarshalAs(UnmanagedType.Struct)] object? GetCachedPropertyValue(int property);
        [return: MarshalAs(UnmanagedType.Struct)] object? GetCachedPropertyValueEx(int property, int ignoreDefault);
        void GetCurrentPatternAs(); void GetCachedPatternAs();
        [return: MarshalAs(UnmanagedType.IUnknown)] object? GetCurrentPattern(int pattern);
        void GetCachedPattern(); void GetCachedParent();
        IUIAutomationElementArray? GetCachedChildren();
        int CurrentProcessId { get; }
        void CurrentControlType(); void CurrentLocalizedControlType(); void CurrentName(); void CurrentAcceleratorKey(); void CurrentAccessKey(); void CurrentHasKeyboardFocus();
        void CurrentIsKeyboardFocusable(); void CurrentIsEnabled(); void CurrentAutomationId(); void CurrentClassName(); void CurrentHelpText(); void CurrentCulture();
        void CurrentIsControlElement(); void CurrentIsContentElement(); void CurrentIsPassword();
        nint CurrentNativeWindowHandle { get; }
        void CurrentItemType(); void CurrentIsOffscreen(); void CurrentOrientation(); void CurrentFrameworkId(); void CurrentIsRequiredForForm(); void CurrentItemStatus();
        void CurrentBoundingRectangle(); void CurrentLabeledBy(); void CurrentAriaRole(); void CurrentAriaProperties(); void CurrentIsDataValidForForm(); void CurrentControllerFor();
        void CurrentDescribedBy(); void CurrentFlowsTo(); void CurrentProviderDescription(); void CachedProcessId();
        int CachedControlType { get; }
        void CachedLocalizedControlType();
        string? CachedName { [return: MarshalAs(UnmanagedType.BStr)] get; }
        void CachedAcceleratorKey(); void CachedAccessKey(); void CachedHasKeyboardFocus(); void CachedIsKeyboardFocusable();
        int CachedIsEnabled { get; }
        string? CachedAutomationId { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string? CachedClassName { [return: MarshalAs(UnmanagedType.BStr)] get; }
        void CachedHelpText(); void CachedCulture(); void CachedIsControlElement(); void CachedIsContentElement(); void CachedIsPassword(); void CachedNativeWindowHandle(); void CachedItemType();
        int CachedIsOffscreen { get; }
        void CachedOrientation(); void CachedFrameworkId(); void CachedIsRequiredForForm(); void CachedItemStatus();
        Rect CachedBoundingRectangle { get; }
    }
    [ComImport, Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationInvokePattern { void Invoke(); }
    [ComImport, Guid("94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationTogglePattern { void Toggle(); }
    [ComImport, Guid("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationValuePattern
    {
        void SetValue([MarshalAs(UnmanagedType.BStr)] string value);
        string? CurrentValue { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentIsReadOnly { get; }
    }
    [ComImport, Guid("a8efa66a-0fda-421a-9194-38021f3578ea"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationSelectionItemPattern { void Select(); void AddToSelection(); void RemoveFromSelection(); int CurrentIsSelected { get; } IUIAutomationElement? CurrentSelectionContainer { get; } }
    [ComImport, Guid("b488300f-d015-4f19-9c29-bb595e3645ef"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationScrollItemPattern { void ScrollIntoView(); }
    [ComImport, Guid("c690fdb2-27a8-423c-812d-429773c9084e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationItemContainerPattern
    {
        IUIAutomationElement? FindItemByProperty(IUIAutomationElement? startAfter, int property, [MarshalAs(UnmanagedType.Struct)] object value);
    }
    [ComImport, Guid("6ba3d7a6-04cf-4f11-8793-a8d1cde9969f"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationVirtualizedItemPattern { void Realize(); }
    [ComImport, Guid("619be086-1f4e-4ee4-bafa-210128738730"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationExpandCollapsePattern { void Expand(); }
    [ComImport, Guid("32eba289-3583-42c9-9c59-3b6d9a1e9b6a"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationTextPattern
    {
        void RangeFromPoint(); void RangeFromChild();
        IUIAutomationTextRangeArray? GetSelection();
        void GetVisibleRanges();
        IUIAutomationTextRange DocumentRange { get; }
        int SupportedTextSelection { get; }
    }
    [ComImport, Guid("ce4ae76a-e717-4c98-81ea-47371d028eb6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationTextRangeArray { int Length { get; } IUIAutomationTextRange GetElement(int index); }
    [ComImport, Guid("a543cc6a-f4ae-494b-8239-c814481187a8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationTextRange
    {
        void Clone(); void Compare(); void CompareEndpoints(); void ExpandToEnclosingUnit(); void FindAttribute();
        IUIAutomationTextRange? FindText([MarshalAs(UnmanagedType.BStr)] string text, int backward, int ignoreCase);
        void GetAttributeValue();
        [return: MarshalAs(UnmanagedType.SafeArray, SafeArraySubType = VarEnum.VT_R8)] double[]? GetBoundingRectangles();
        void GetEnclosingElement();
        [return: MarshalAs(UnmanagedType.BStr)] string GetText(int maxLength);
        void Move(); void MoveEndpointByUnit();
        void MoveEndpointByRange(int endpoint, IUIAutomationTextRange target, int targetEndpoint);
        void Select(); void AddToSelection(); void RemoveFromSelection(); void ScrollIntoView(int alignToTop);
    }
}
