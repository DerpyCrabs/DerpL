import unittest

from rawptr_audit import violations


class PointerBoundary(unittest.TestCase):
    def test_foreign_pointers(self):
        source = """
@extern("C") pub fn unref(p:*mut u8);
pub fn load[T](p: *T, consume: fn() can(RawPtr)) can(Ffi) { trust(RawPtr) { consume(); } }
pub fn decode(
    value: usize
) { trust(RawPtr) { let p = value as *u8; } }
pub fn pass(proxy: usize) { forward(proxy); }
"""
        self.assertEqual(list(violations(source)), [(2, 'unref'), (3, 'load'), (4, 'decode'), (7, 'pass')])

    def test_borrow_and_capability(self):
        source = """
// pub fn commented(p: *u8) {}
pub fn bytes(data: Slice[u8], count: usize) { print("pub fn ignored(p:*u8)"); }
pub fn read[T](p: *T) -> T can(Ffi, RawPtr) { return *p; }
pub fn address() -> *u8 { return c_literal("ok"); }
"""
        self.assertEqual(list(violations(source)), [])

    def test_integer_aliases(self):
        source = """
pub fn a(value: usize) { let x = value; let p = (x) as *mut u8; }
pub fn b(value: usize) { var y: usize = value; let p = y as *u8; }
pub fn c(bytes: usize) { let size = bytes; reserve(size); }
"""
        self.assertEqual(list(violations(source)), [(2, 'a'), (3, 'b')])
