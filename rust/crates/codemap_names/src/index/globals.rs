use rustc_hash::FxHashSet;

use super::resolve::Space;
use crate::texts::{Name, Texts};

pub(super) struct Globals {
    anywhere: FxHashSet<Name>,
    types: FxHashSet<Name>,
}

impl Globals {
    pub(super) fn new(texts: &mut Texts) -> Self {
        Self {
            anywhere: GLOBALS.iter().map(|name| texts.name(name)).collect(),
            types: TYPE_GLOBALS.iter().map(|name| texts.name(name)).collect(),
        }
    }

    pub(super) fn has(&self, name: Name, space: Space) -> bool {
        self.anywhere.contains(&name) || space == Space::Type && self.types.contains(&name)
    }
}

#[rustfmt::skip]
const TYPE_GLOBALS: &[&str] = &[
    "Record", "Partial", "Required", "Readonly", "Pick", "Omit", "Exclude", "Extract",
    "NonNullable", "Parameters", "ReturnType", "InstanceType", "Awaited", "ThisType",
    "ThisParameterType", "OmitThisParameter", "ConstructorParameters", "Uppercase", "Lowercase",
    "Capitalize", "Uncapitalize", "ReadonlyArray", "ReadonlyMap", "ReadonlySet", "Array", "Map",
    "Set", "WeakMap", "WeakSet", "Promise", "Date", "RegExp", "RegExpExecArray",
    "RegExpMatchArray", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
    "Iterable", "IterableIterator", "Iterator", "AsyncIterable", "AsyncIterator", "Generator",
    "AsyncGenerator", "MessageEvent", "Event", "EventTarget", "Worker", "Window", "Document",
    "HTMLElement", "URL", "URLSearchParams", "Buffer", "Uint8Array", "Uint16Array", "Uint32Array",
    "Int8Array", "Int16Array", "Int32Array", "Float32Array", "Float64Array", "BigInt64Array",
    "BigUint64Array", "ArrayBuffer", "SharedArrayBuffer", "DataView", "Function", "Object",
    "String", "Number", "Boolean", "Symbol", "BigInt", "ErrorEvent", "MessagePort",
    "MessageChannel", "BroadcastChannel", "FormData", "FileReader", "Headers", "Request",
    "Response", "Element", "Node", "HTMLDivElement", "HTMLSpanElement", "HTMLInputElement",
    "HTMLButtonElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLOptionElement",
    "HTMLAnchorElement", "HTMLFormElement", "HTMLImageElement", "HTMLCanvasElement",
    "HTMLIFrameElement", "HTMLParagraphElement", "HTMLHeadingElement", "HTMLUListElement",
    "HTMLOListElement", "HTMLLIElement", "HTMLTableElement", "HTMLTableRowElement",
    "HTMLTableCellElement", "HTMLTableSectionElement", "HTMLLabelElement", "HTMLDialogElement",
    "HTMLVideoElement", "HTMLAudioElement", "HTMLMediaElement", "HTMLScriptElement",
    "HTMLLinkElement", "HTMLStyleElement", "SVGElement", "SVGSVGElement", "SVGGElement",
    "SVGPathElement", "SVGRectElement", "SVGCircleElement", "SVGEllipseElement",
    "SVGPolygonElement", "SVGPolylineElement", "SVGLineElement", "SVGTextElement", "EventListener",
    "EventListenerOrEventListenerObject", "MouseEvent", "KeyboardEvent", "PointerEvent",
    "TouchEvent", "WheelEvent", "FocusEvent", "ClipboardEvent", "DragEvent", "InputEvent",
    "SubmitEvent", "CustomEvent", "AnimationEvent", "TransitionEvent", "UIEvent", "ProgressEvent",
    "PopStateEvent", "HashChangeEvent", "BeforeUnloadEvent", "IntersectionObserver",
    "IntersectionObserverEntry", "IntersectionObserverInit", "ResizeObserver",
    "ResizeObserverEntry", "MutationObserver", "MutationRecord", "PerformanceObserver",
    "RequestInit", "RequestInfo", "ResponseInit", "Storage", "Location", "History", "Navigator",
    "Screen", "FileList", "DataTransfer", "DataTransferItem", "DataTransferItemList", "Selection",
    "Range", "DOMRect", "DOMRectReadOnly", "DOMTokenList", "NodeList", "HTMLCollection",
    "NamedNodeMap", "CSSStyleDeclaration", "CSSStyleSheet", "ReactNode", "ReactElement",
    "ReactChild", "ReactChildren", "ReactFragment", "ReactPortal", "ComponentType",
    "ComponentProps", "ComponentPropsWithRef", "ComponentPropsWithoutRef", "PropsWithChildren",
    "PropsWithRef", "PropsWithoutRef", "FC", "FunctionComponent", "VFC", "VoidFunctionComponent",
    "Dispatch", "SetStateAction", "Ref", "RefObject", "MutableRefObject", "RefCallback",
    "ForwardedRef", "ForwardRefRenderFunction", "ForwardRefExoticComponent", "ExoticComponent",
    "Context", "Provider", "Consumer", "EffectCallback", "DependencyList", "Reducer",
    "ReducerAction", "ReducerState", "JSXElementConstructor", "HTMLAttributes",
    "AllHTMLAttributes", "DetailedHTMLProps", "DOMAttributes", "CSSProperties", "Key",
    "SyntheticEvent", "ChangeEvent", "FormEvent", "InvalidEvent", "ButtonHTMLAttributes",
    "InputHTMLAttributes", "TextareaHTMLAttributes", "SelectHTMLAttributes",
    "AnchorHTMLAttributes", "FormHTMLAttributes", "ImgHTMLAttributes", "LabelHTMLAttributes",
];

#[rustfmt::skip]
const GLOBALS: &[&str] = &[
    "console", "window", "document", "globalThis", "global", "process", "Buffer", "setTimeout",
    "setInterval", "clearTimeout", "clearInterval", "queueMicrotask", "requestAnimationFrame",
    "cancelAnimationFrame", "fetch", "Headers", "Request", "Response", "URL", "URLSearchParams",
    "FormData", "Blob", "File", "FileReader", "Image", "AbortController", "AbortSignal",
    "structuredClone", "atob", "btoa", "JSON", "Math", "Date", "Promise", "Object", "Array", "Map",
    "Set", "WeakMap", "WeakSet", "Symbol", "Reflect", "Proxy", "Number", "String", "Boolean",
    "BigInt", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "Infinity",
    "NaN", "undefined", "null", "true", "false", "this", "arguments", "super", "new", "void",
    "typeof", "instanceof", "in", "of", "isNaN", "isFinite", "parseInt", "parseFloat",
    "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "performance", "import",
    "require", "module", "exports", "__dirname", "__filename", "self", "Bun", "Deno", "RegExp",
    "Iterator", "AsyncIterator", "React", "IntersectionObserver", "ResizeObserver",
    "MutationObserver", "PerformanceObserver", "Event", "CustomEvent",
];
