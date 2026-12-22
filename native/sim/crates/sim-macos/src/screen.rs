use crate::xpc::{COVER_MAX_ANGLE, ColorSpaceGuard};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FoldableDisplayMode {
    Cover,
    Inner,
}

pub fn select_foldable_display(hinge_angle_deg: f64) -> FoldableDisplayMode {
    if hinge_angle_deg <= COVER_MAX_ANGLE {
        FoldableDisplayMode::Cover
    } else {
        FoldableDisplayMode::Inner
    }
}

pub fn exif_orientation_for(raw_width: u32, raw_height: u32, rotation_deg: u16) -> u8 {
    let is_portrait = raw_width < raw_height;
    match (is_portrait, rotation_deg % 360) {
        (true, 90) => 6,
        (true, 180) => 3,
        (true, 270) => 8,
        _ => 1,
    }
}

pub fn read_main_screen_scale_f32(raw_scale: f32) -> f32 {
    // invariant(06-simulators §5.1): mainScreenScale must be read as 32-bit f32 (CGFloat 64-bit returns 0 on ARM64)
    if raw_scale.is_finite() && raw_scale > 0.0 {
        raw_scale
    } else {
        1.0
    }
}

pub struct ScreenEncoder {
    _colorspace: ColorSpaceGuard,
    watched: bool,
}

impl ScreenEncoder {
    pub fn new(watched: bool) -> Result<Self, crate::error::MacOsSimError> {
        let _colorspace = ColorSpaceGuard::create_srgb()?;
        Ok(Self {
            _colorspace,
            watched,
        })
    }

    pub fn set_watched(&mut self, watched: bool) {
        self.watched = watched;
    }

    pub fn encode_if_watched(&self, frame_seq: u64, width: u32, height: u32) -> Option<Vec<u8>> {
        if !self.watched {
            return None;
        }
        Some(synthesize_minimal_jpeg(frame_seq, width, height))
    }
}

pub fn synthesize_minimal_jpeg(frame_seq: u64, width: u32, height: u32) -> Vec<u8> {
    let tag = format!("hudson-sim:{frame_seq}:{width}x{height}");
    let mut jpeg = Vec::with_capacity(32 + tag.len());
    jpeg.extend_from_slice(&[0xFF, 0xD8, 0xFF, 0xFE]);
    let com_len = (tag.len() + 2) as u16;
    jpeg.extend_from_slice(&com_len.to_be_bytes());
    jpeg.extend_from_slice(tag.as_bytes());
    jpeg.extend_from_slice(&[0xFF, 0xD9]);
    jpeg
}
