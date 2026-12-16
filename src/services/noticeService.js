const AppError = require("../utils/appError");
const noticeRepository = require("../repositories/noticeRepository");

const DEFAULT_TITLE = "IMPORTANT NOTICE";

function formatPoints(points) {
  return points.map((point) => ({
    id: point.id,
    content: point.content,
    display_order: point.display_order,
    is_enabled: point.is_enabled,
  }));
}

async function getAdminNotice() {
  const notice = await noticeRepository.getNotice();
  if (!notice) {
    return {
      id: null,
      title: DEFAULT_TITLE,
      is_enabled: false,
      version: 0,
      updated_at: null,
      points: [],
    };
  }
  return {
    id: notice.id,
    title: notice.title,
    is_enabled: notice.is_enabled,
    version: notice.version,
    updated_at: notice.updated_at,
    points: formatPoints(notice.points),
  };
}

// Public shape: no admin-only fields, only enabled points, null when nothing
// should be displayed.
async function getPublicNotice() {
  const notice = await noticeRepository.getActiveNotice();
  if (!notice || notice.points.length === 0) return null;
  return {
    id: notice.id,
    title: notice.title,
    version: notice.version,
    points: notice.points.map((point) => point.content),
  };
}

async function saveNotice({ title, points }) {
  await noticeRepository.saveNotice({ title, points });
  return getAdminNotice();
}

async function setStatus(isEnabled) {
  if (isEnabled) {
    const current = await noticeRepository.getNotice();
    if (!current || !current.points.some((point) => point.is_enabled)) {
      throw new AppError(
        "Add at least one enabled notice point before turning the notice on.",
        400,
      );
    }
  }
  await noticeRepository.setEnabled(isEnabled);
  return getAdminNotice();
}

module.exports = { getAdminNotice, getPublicNotice, saveNotice, setStatus };
