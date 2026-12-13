//! Synchronous Linux ABI for anomalyco/rune. Only the waker may travel to a
//! worker. Window callbacks borrow the Derp driver until App::try_run returns.
//! Rune owns all text retained across a callback, including TextEdit and IME.
use rune::{
    App, AppSpec, Cx, El, ScrollSpec, TextEdit, Tx, Waker, col, el, row, text, text_input, tok,
};
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::rc::Rc;
use std::time::Duration;

type Callback = extern "C" fn(*mut c_void, *mut c_void, u32, u64, *const u8, usize) -> i32;

enum Node {
    Stack(bool, bool, f32, f32, Vec<Node>),
    Label(String, bool),
    Button(u64, String),
    Input(u64, String, String),
}

#[derive(Default)]
struct Tree {
    stack: Vec<Node>,
    root: Option<Node>,
    ids: HashSet<u64>,
    edits: HashSet<u64>,
}

impl Tree {
    fn push(&mut self, node: Node) -> i32 {
        if let Some(Node::Stack(_, _, _, _, children)) = self.stack.last_mut() {
            children.push(node);
        } else if self.root.is_none() {
            self.root = Some(node);
        } else {
            return 2;
        }
        0
    }
}

struct Frame<'a> {
    tree: Tree,
    tx: &'a mut Tx,
    wake: &'a Waker,
}

struct State {
    context: *mut c_void,
    callback: Callback,
    status: Rc<Cell<i32>>,
    title: String,
    wake: Waker,
    root: Option<Node>,
    fields: HashMap<u64, TextEdit>,
    started: bool,
}

impl State {
    fn step(&mut self, tx: &mut Tx, kind: u32, id: u64) -> bool {
        if self.status.get() != 0 {
            return false;
        }
        let value = if kind == 2 {
            let Some(edit) = self.fields.get(&id) else {
                return false;
            };
            edit.text.as_str()
        } else {
            ""
        };
        let mut frame = Frame {
            tx,
            tree: Tree::default(),
            wake: &self.wake,
        };
        let rc = (self.callback)(
            self.context,
            (&raw mut frame).cast(),
            kind,
            id,
            value.as_ptr(),
            value.len(),
        );
        let next = frame.tree;
        if rc != 0 || !next.stack.is_empty() || (self.root.is_none() && next.root.is_none()) {
            self.status.set(if rc == 0 { 2 } else { rc });
            tx.quit();
            return false;
        }
        let Some(root) = next.root else { return false };
        self.fields.retain(|id, _| next.edits.contains(id));
        root.sync(&mut self.fields);
        self.root = Some(root);
        true
    }

    fn poll(&mut self, _: f64, tx: &mut Tx) -> bool {
        if self.started {
            return self.step(tx, 1, 0);
        }
        self.started = true;
        tx.set_title(self.title.clone());
        self.step(tx, 0, 0)
    }
}

impl Node {
    fn sync(&self, edits: &mut HashMap<u64, TextEdit>) {
        match self {
            Self::Stack(_, _, _, _, nodes) => {
                for n in nodes {
                    n.sync(edits);
                }
            }
            Self::Input(id, _, value) => {
                let edit = edits.entry(*id).or_default();
                if &edit.text != value {
                    edit.replace_text(value);
                }
            }
            _ => {}
        }
    }

    fn view(&self, s: &State, theme: &tok::Theme) -> El {
        use tok::type_::{BODY, LABEL, TITLE};
        match self {
            Self::Stack(horizontal, scroll, gap, pad, children) => {
                let mut e = if *horizontal { row().center_y() } else { col() };
                e = e.gap(*gap).padding(*pad);
                if *scroll {
                    e = e
                        .scroll(ScrollSpec {
                            stick_bottom: false,
                        })
                        .grow(1.)
                        .shrink()
                        .min_h(0.);
                }
                for child in children {
                    e = e.child(child.view(s, theme));
                }
                e
            }
            Self::Label(value, title) => text(value.clone())
                .font(if *title { TITLE } else { BODY })
                .color(theme.text),
            Self::Button(id, label) => {
                let id = *id;
                el().key(id.to_string())
                    .label(label)
                    .focusable(true)
                    .h(38.)
                    .px(16.)
                    .center()
                    .radius(9.)
                    .fill(theme.control_off)
                    .child(text(label.clone()).font(LABEL).color(theme.text))
                    .on_press_tx(move |s: &mut State, tx| {
                        s.step(tx, 3, id);
                    })
            }
            Self::Input(id, label, _) => {
                let id = *id;
                text_input(&s.fields[&id], BODY)
                    .key(id.to_string())
                    .label(label)
                    .placeholder(label.clone(), theme.text_secondary)
                    .color(theme.text)
                    .h(44.)
                    .padding(12.)
                    .radius(10.)
                    .fill(theme.card)
                    .grow(1.)
                    .on_edit(move |s: &mut State| s.fields.entry(id).or_default())
                    .on_input_change(move |s: &mut State, tx| {
                        s.step(tx, 2, id);
                    })
                    .on_submit(move |s: &mut State, tx| {
                        s.step(tx, 4, id);
                    })
            }
        }
    }
}

fn view(s: &State, _: &mut Cx<State>) -> El {
    let theme = tok::theme(true);
    match &s.root {
        Some(root) => root.view(s, &theme).w_full().h_full().fill(theme.bg),
        None => el(),
    }
}

// SAFETY: the matching Derp module passes valid borrowed byte ranges for
// this call. Never dereference a zero-length pointer or retain a slice.
unsafe fn owned(ptr: *const u8, len: usize) -> Option<String> {
    if len == 0 {
        return Some(String::new());
    }
    if ptr.is_null() || len > isize::MAX as usize {
        return None;
    }
    std::str::from_utf8(unsafe { std::slice::from_raw_parts(ptr, len) })
        .ok()
        .map(str::to_owned)
}

#[unsafe(no_mangle)]
unsafe extern "C" fn derp_rune_v1_run(
    context: *mut c_void,
    callback: Callback,
    title: *const u8,
    len: usize,
    width: u32,
    height: u32,
    mode: u32,
    path: *const u8,
    size: usize,
) -> i32 {
    let result = std::panic::catch_unwind(|| {
        let Some(title) = (unsafe { owned(title, len) }) else {
            return 1;
        };
        if width == 0 || height == 0 {
            return 1;
        }
        let args = match mode {
            0 => vec![],
            1 | 2 => match unsafe { owned(path, size) } {
                Some(path) if !path.is_empty() => {
                    vec![if mode == 1 { "--snap" } else { "--tree" }.to_owned(), path]
                }
                _ => return 1,
            },
            _ => return 1,
        };
        // Returning through the ABI is required for cancellation and linear cleanup.
        rune::orderly_exit();
        let mut spec = AppSpec::new(
            "DerpLang",
            (width as f32, height as f32),
            || unreachable!(),
            view,
        );
        spec.min_size = Some((1., 1.));
        spec.setup = Some(|s, wake| s.wake = wake);
        spec.poll = Some(State::poll);
        let status = Rc::new(Cell::new(0));
        let state = State {
            context,
            callback,
            title,
            status: status.clone(),
            started: false,
            root: None,
            fields: HashMap::new(),
            wake: std::sync::Arc::new(|| {}),
        };
        if let Err(e) = App::new(spec).init(move || state).args(args).try_run() {
            eprintln!("Rune: {e}");
            return 4;
        }
        status.get()
    })
    .unwrap_or(4);
    rune::text::release_system_collection();
    result
}

#[unsafe(no_mangle)]
extern "C" fn derp_rune_v1_begin(
    f: &mut Frame,
    horizontal: bool,
    scroll: bool,
    gap: u32,
    padding: u32,
) -> i32 {
    if f.tree.stack.len() >= 64 {
        return 2;
    }
    f.tree.stack.push(Node::Stack(
        horizontal,
        scroll,
        gap as f32,
        padding as f32,
        Vec::new(),
    ));
    0
}

#[unsafe(no_mangle)]
extern "C" fn derp_rune_v1_end(f: &mut Frame) -> i32 {
    match f.tree.stack.pop() {
        Some(n) => f.tree.push(n),
        None => 2,
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn derp_rune_v1_label(f: &mut Frame, p: *const u8, n: usize, title: bool) -> i32 {
    let Some(s) = (unsafe { owned(p, n) }) else {
        return 1;
    };
    f.tree.push(Node::Label(s, title))
}

#[unsafe(no_mangle)]
unsafe extern "C" fn derp_rune_v1_input(
    f: &mut Frame,
    id: u64,
    p: *const u8,
    n: usize,
    v: *const u8,
    len: usize,
) -> i32 {
    let Some(label) = (unsafe { owned(p, n) }) else {
        return 1;
    };
    let Some(value) = (unsafe { owned(v, len) }) else {
        return 1;
    };
    if id == 0 || !f.tree.ids.insert(id) {
        return 3;
    }
    f.tree.edits.insert(id);
    f.tree.push(Node::Input(id, label, value))
}

#[unsafe(no_mangle)]
unsafe extern "C" fn derp_rune_v1_button(f: &mut Frame, id: u64, p: *const u8, n: usize) -> i32 {
    let Some(label) = (unsafe { owned(p, n) }) else {
        return 1;
    };
    if id == 0 || !f.tree.ids.insert(id) {
        return 3;
    }
    f.tree.push(Node::Button(id, label))
}

#[unsafe(no_mangle)]
extern "C" fn derp_rune_v1_focus(f: &mut Frame, id: u64) {
    f.tx.focus_when_shown(id.to_string(), false);
}

#[unsafe(no_mangle)]
extern "C" fn derp_rune_v1_quit(f: &mut Frame) {
    f.tx.quit();
}

#[unsafe(no_mangle)]
extern "C" fn derp_rune_v1_timer(f: &mut Frame, nanos: u64) {
    f.tx.wake_after(Duration::from_nanos(nanos));
}

#[unsafe(no_mangle)]
extern "C" fn derp_rune_v1_resize(f: &mut Frame, w: u32, h: u32) {
    f.tx.resize_window_instant((w as f32, h as f32));
}

#[unsafe(no_mangle)]
unsafe extern "C" fn derp_rune_v1_copy(f: &mut Frame, p: *const u8, n: usize) -> i32 {
    let Some(value) = (unsafe { owned(p, n) }) else {
        return 1;
    };
    f.tx.copy(value);
    0
}

#[unsafe(no_mangle)]
extern "C" fn derp_rune_v1_waker(f: &Frame) -> *mut Waker {
    Box::into_raw(Box::new(f.wake.clone()))
}

#[unsafe(no_mangle)]
extern "C" fn derp_rune_v1_signal(wake: &Waker) {
    wake();
}

#[unsafe(no_mangle)]
unsafe extern "C" fn derp_rune_v1_drop(wake: *mut Waker) {
    // SAFETY: Wake is a linear owner of exactly one Box returned by v1_waker.
    unsafe {
        drop(Box::from_raw(wake));
    }
}
