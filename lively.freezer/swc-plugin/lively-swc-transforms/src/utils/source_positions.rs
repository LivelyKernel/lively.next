use swc_common::BytePos;

/// Converts the positions of SWC spans into offsets of the module source as a JavaScript string.
///
/// SWC spans are UTF-8 byte positions, counted from 1 for the first file of a source map.
/// JavaScript strings index UTF-16 code units, which are fewer than the bytes after a non-ASCII
/// character. Without the source, offsets are byte offsets.
pub struct SourcePositions {
    /// For each non-ASCII character: the byte offset after it, and how many more bytes than
    /// UTF-16 code units the source has up to there.
    excess_bytes: Vec<(u32, u32)>,
}

impl SourcePositions {
    pub fn new(source: Option<&str>) -> Self {
        let mut excess_bytes = Vec::new();
        let mut excess = 0;
        for (index, character) in source.unwrap_or("").char_indices() {
            let bytes = character.len_utf8();
            if bytes > 1 {
                excess += (bytes - character.len_utf16()) as u32;
                excess_bytes.push(((index + bytes) as u32, excess));
            }
        }
        Self { excess_bytes }
    }

    /// The offset in the source of the span position `pos`.
    pub fn offset(&self, pos: BytePos) -> u32 {
        let byte_offset = pos.0.saturating_sub(1);
        let preceding = self
            .excess_bytes
            .partition_point(|(end, _)| *end <= byte_offset);
        byte_offset - preceding.checked_sub(1).map_or(0, |i| self.excess_bytes[i].1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_offsets_count_utf16_code_units() {
        let source = "// λ → 😀\nclass A {}";
        let positions = SourcePositions::new(Some(source));
        let class_byte_pos = BytePos(source.find("class").unwrap() as u32 + 1);
        let class_offset = source.encode_utf16().count() - "class A {}".len();
        assert_eq!(positions.offset(class_byte_pos), class_offset as u32);
        assert_eq!(positions.offset(BytePos(1)), 0);
        assert_eq!(SourcePositions::new(None).offset(class_byte_pos), class_byte_pos.0 - 1);
    }
}
