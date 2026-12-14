// Fixed styling shared with tests/fixtures/rune_bench. The mixer separately
// compares rune-kit's themed, accessible tab and selection controls.
use rune::{App, AppSpec, Color, Cx, El, col, color::hex, el, row, text, tok::type_::BODY};

const LABELS: [&str; 12] = [
    "Project", "Terminal", "Files", "Music", "Chat", "Editor", "Browser", "Calendar", "Settings",
    "Tasks", "Photos", "Mail",
];

#[derive(Clone, Copy)]
enum Scene {
    Panel,
    Menu,
    Tabs,
}

struct Model {
    scene: Scene,
    active: usize,
}

fn view(s: &Model, _: &mut Cx<Model>) -> El {
    let (width, height, count) = match s.scene {
        Scene::Menu => (348., 34., 12),
        Scene::Panel => (102., 26., 5),
        Scene::Tabs => (100., 28., 12),
    };
    let vertical = matches!(s.scene, Scene::Menu);
    let mut root = (if vertical { col() } else { row() })
        .w_full()
        .h_full()
        .items_center()
        .px(6.)
        .py(5.)
        .gap(6.)
        .fill(hex("#16171b").unwrap());
    for (i, label) in LABELS.iter().take(count).enumerate() {
        let control = row()
            .key(format!("item{i}"))
            .label(*label)
            .focusable(true)
            .size(width, height)
            .px(8.)
            .radius(6.)
            .items_center()
            .fill(hex(if i == s.active { "#355d86" } else { "#24252a" }).unwrap())
            .child(text(*label).font(BODY).color(Color::WHITE))
            .on_press(move |s: &mut Model| s.active = i);
        root = root.child(if vertical {
            control
        } else {
            control.justify_center()
        });
    }
    if matches!(s.scene, Scene::Panel) {
        let status = if s.active % 2 == 0 {
            "Wi-Fi    72%    19:25"
        } else {
            "Wi-Fi    73%    19:26"
        };
        root = root
            .child(el().grow(1.))
            .child(text(status).font(BODY).color(Color::WHITE));
    }
    root
}

fn workload() -> (Scene, (f32, f32)) {
    match std::env::var("RUNE_WORKLOAD").unwrap().as_str() {
        "panel" => (Scene::Panel, (1920., 36.)),
        "menu" => (Scene::Menu, (360., 484.)),
        "tabs" => (Scene::Tabs, (1280., 42.)),
        _ => panic!("unknown scene"),
    }
}

fn main() {
    rune::orderly_exit();
    let mut spec = AppSpec::new(
        "Workload",
        workload().1,
        || Model {
            scene: workload().0,
            active: 0,
        },
        view,
    );
    spec.min_size = Some((1., 1.));
    App::new(spec).try_run().expect("Rune workload");
}
