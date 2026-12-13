// Independent Rune rendering of the DerpLang fixture.
use rune::tok::{
    self,
    type_::{BODY, LABEL, TITLE},
};
use rune::{App, AppSpec, Cx, El, ScrollSpec, TextEdit, col, el, row, text, text_input};

#[derive(Default)]
struct State {
    query: TextEdit,
}

fn view(s: &State, _: &mut Cx<State>) -> El {
    let t = tok::theme(true);
    let search = text_input(&s.query, BODY)
        .key("2")
        .label("Search")
        .placeholder("Search", t.text_secondary)
        .color(t.text)
        .h(44.)
        .padding(12.)
        .radius(10.)
        .fill(t.card)
        .grow(1.)
        .on_edit(|s: &mut State| &mut s.query);
    let close = el()
        .key("3")
        .label("Close")
        .focusable(true)
        .h(38.)
        .px(16.)
        .center()
        .radius(9.)
        .fill(t.control_off)
        .child(text("Close").font(LABEL).color(t.text))
        .on_press_tx(|_: &mut State, tx| tx.quit());
    let mut list = col()
        .gap(8.)
        .padding(0.)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .grow(1.)
        .shrink()
        .min_h(0.);
    for item in ["Atlas", "Luna", "Terra"] {
        list = list.child(text(item).font(BODY).color(t.text));
    }
    col()
        .gap(12.)
        .padding(24.)
        .child(text("Library").font(TITLE).color(t.text))
        .child(
            row()
                .center_y()
                .gap(8.)
                .padding(0.)
                .child(search)
                .child(close),
        )
        .child(list)
        .w_full()
        .h_full()
        .fill(t.bg)
}

fn main() {
    rune::orderly_exit();
    let mut spec = AppSpec::new("DerpLang Rune", (600., 360.), State::default, view);
    spec.min_size = Some((1., 1.));
    App::new(spec).try_run().expect("native Rune reference");
}
