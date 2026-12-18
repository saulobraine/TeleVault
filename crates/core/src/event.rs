#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoreEventKind {
    Started,
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreEvent {
    pub sequence: u64,
    pub kind: CoreEventKind,
}
