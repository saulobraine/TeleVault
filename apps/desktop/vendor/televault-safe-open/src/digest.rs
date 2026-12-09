//! CRC32 (IEEE 802.3) used only to detect accidental or racing mutation of the
//! opened file between the streamed body and the VERIFY recheck. This is an
//! integrity tripwire over a handle whose sharing mode already denies writers;
//! it is not a MAC and carries no secret.

const fn build_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut index = 0usize;
    while index < 256 {
        let mut value = index as u32;
        let mut bit = 0;
        while bit < 8 {
            value = if value & 1 != 0 {
                0xEDB8_8320 ^ (value >> 1)
            } else {
                value >> 1
            };
            bit += 1;
        }
        table[index] = value;
        index += 1;
    }
    table
}

const TABLE: [u32; 256] = build_table();

pub struct Crc32 {
    state: u32,
}

impl Default for Crc32 {
    fn default() -> Self {
        Self { state: 0xFFFF_FFFF }
    }
}

impl Crc32 {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn update(&mut self, bytes: &[u8]) {
        let mut state = self.state;
        for byte in bytes {
            let slot = ((state ^ u32::from(*byte)) as usize) & 0xFF;
            state = TABLE[slot] ^ (state >> 8);
        }
        self.state = state;
    }

    pub fn finish(&self) -> u32 {
        self.state ^ 0xFFFF_FFFF
    }
}

#[cfg(test)]
mod tests {
    use super::Crc32;

    #[test]
    fn crc32_matches_known_vectors() {
        let empty = Crc32::new();
        assert_eq!(empty.finish(), 0);

        let mut digits = Crc32::new();
        digits.update(b"123456789");
        assert_eq!(digits.finish(), 0xCBF4_3926);

        let mut split = Crc32::new();
        split.update(b"1234");
        split.update(b"56789");
        assert_eq!(split.finish(), 0xCBF4_3926);
    }
}
