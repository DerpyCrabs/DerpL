// Test application for Anomaly's Rune and rune-kit. The SDK never links it.
use rune::{App, AppSpec, Cx, El, Tx, col, row};
use rune_kit::{Checkbox, Kit, SegmentedControl, Select, Slider};

const CHANNELS: [&str; 3] = ["Speakers", "Headphones", "HDMI"];

struct Mixer {
    level: f32,
    muted: bool,
    tab: usize,
    output: String,
    open: bool,
}

fn view(s: &Mixer, _: &mut Cx<Mixer>) -> El {
    let k = Kit::neutral(true);
    let mut layer = Vec::new();
    let slider = Slider::new("volume", s.level)
        .label("Volume")
        .hide_label()
        .range(0.0..=100.0)
        .step(1.)
        .width(218.)
        .disabled(s.muted)
        .on_change(|s: &mut Mixer, level, _| s.level = level)
        .build(&k);
    let mute = Checkbox::new(s.muted)
        .label("Mute")
        .on_toggle(|s: &mut Mixer| s.muted = !s.muted)
        .build(&k)
        .key("mute");
    let tabs = SegmentedControl::new(&["Voice", "Music", "Game"], Some(s.tab))
        .as_tabs()
        .fit()
        .on_pick(|s: &mut Mixer, index, _| s.tab = index)
        .build(&k);
    let select = Select::new("output", &CHANNELS)
        .label("Output")
        .appearance(rune_kit::SelectAppearance::Field)
        .current(Some(&s.output))
        .width(218.)
        .menu_width(218.)
        .open(s.open)
        .on_toggle(|s: &mut Mixer| s.open = !s.open)
        .on_close(|s: &mut Mixer| s.open = false)
        .on_choose(|s: &mut Mixer, value: &str, _: &mut Tx| {
            s.output = value.to_owned();
            s.open = false;
        })
        .build(&k, &mut layer);
    let mut root = col()
        .w_full()
        .h_full()
        .padding(24.)
        .gap(8.)
        .fill(k.c.page)
        .child(slider)
        .child(row().h(32.).center_y().child(mute))
        .child(tabs)
        .child(select)
        .child(rune::el().size(218., 100.).fill(rune::Color {
            r: rune::color::srgb_decode(34. / 255.),
            g: rune::color::srgb_decode(68. / 255.),
            b: rune::color::srgb_decode(102. / 255.),
            a: 1.,
        }));
    for overlay in layer {
        root = root.child(overlay);
    }
    root
}

// Absolute sampling from each target change, independent of DerpL's
// incremental frame integration. One step simulates a late frame.
fn motion() {
    for bounce in [0., 0.15, 0.3, -0.5] {
        let spring = rune::Spring::new(0.5, bounce);
        let mut start = (20., 0.);
        for target in [85., 10., 50.] {
            let mut end = start;
            let mut ticks = 0;
            for frame in 0..24 {
                ticks += if frame == 7 { 5 } else { 1 };
                end = spring.sample(start.0, start.1, target, ticks as f32 / 120.);
                println!("{} {}", end.0, end.1);
            }
            start = end;
        }
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--motion") {
        return motion();
    }
    rune::orderly_exit();
    let spec = AppSpec::new(
        "Rune Mixer",
        (320., 320.),
        || Mixer {
            level: 20.,
            muted: false,
            tab: 1,
            output: CHANNELS[1].into(),
            open: false,
        },
        view,
    );
    App::new(spec).try_run().expect("Rune mixer");
}
