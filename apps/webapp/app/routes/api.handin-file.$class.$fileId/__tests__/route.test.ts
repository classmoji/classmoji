/**
 * A hand-in file download streams the object from the media bucket after the
 * gate: the student's own file with no VIEW row, a staff read with one, a
 * missing file or object a 404, and a server with no bucket a 503 (no VIEW row
 * for either). A HEAD opens no object and writes no row; a failure after the
 * object is opened cancels its body. The headers keep it an attachment,
 * opaque, never sniffed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  findFileForDownload: vi.fn(),
  openFile: vi.fn(),
  handInFilesAvailable: vi.fn(() => true),
  recordView: vi.fn(async () => {}),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignmentSubmission: {
      findFileForDownload: mocks.findFileForDownload,
      openFile: mocks.openFile,
      handInFilesAvailable: mocks.handInFilesAvailable,
    },
    contentDelivery: {
      contentDispositionFor: (name: string) => `attachment; filename="${name}"`,
    },
  },
}));
vi.mock('~/utils/helpers', () => ({ assertClassroomAccess: mocks.gate }));
vi.mock('~/utils/viewAudit.server', () => ({ recordView: mocks.recordView }));

const { loader } = await import('../route.ts');

const FILE = {
  filename: 'essay.pdf',
  contentType: 'application/pdf',
  sizeBytes: 5,
  storageKey: 'h/c/s/f',
  submissionId: 'sub-1',
  assignmentId: 'a-1',
  studentId: 'stu-1',
  isOwn: true,
};

const load = (method = 'GET') =>
  loader({
    params: { class: 'intro', fileId: 'f-1' },
    request: new Request('http://localhost/api/handin-file/intro/f-1', { method }),
  } as never) as Promise<Response>;

const catchResponse = async () => {
  try {
    await load();
  } catch (error) {
    return error as Response;
  }
  throw new Error('expected a thrown response');
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handInFilesAvailable.mockReturnValue(true);
  mocks.gate.mockResolvedValue({
    userId: 'stu-1',
    classroom: { id: 'class-1' },
    membership: { role: 'STUDENT' },
  });
  mocks.findFileForDownload.mockResolvedValue(FILE);
  mocks.openFile.mockResolvedValue({ body: new Blob(['hello']).stream(), length: 5 });
});

describe('hand-in file download', () => {
  it('streams the student’s own file as an opaque attachment, with no VIEW row', async () => {
    const response = await load();
    expect(await response.text()).toBe('hello');
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': '5',
      'content-disposition': 'attachment; filename="essay.pdf"',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    });
    expect(mocks.findFileForDownload).toHaveBeenCalledWith({
      classroomId: 'class-1',
      fileId: 'f-1',
      viewerId: 'stu-1',
      viewerIsTeachingTeam: false,
    });
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('records a VIEW row for a staff read', async () => {
    mocks.gate.mockResolvedValue({
      userId: 'ta-1',
      classroom: { id: 'class-1' },
      membership: { role: 'ASSISTANT' },
    });
    mocks.findFileForDownload.mockResolvedValue({ ...FILE, isOwn: false });
    await load();
    expect(mocks.findFileForDownload).toHaveBeenCalledWith(
      expect.objectContaining({ viewerId: 'ta-1', viewerIsTeachingTeam: true })
    );
    expect(mocks.recordView).toHaveBeenCalledOnce();
  });

  it('answers 404 for a file it may not see, or whose object is missing', async () => {
    mocks.findFileForDownload.mockResolvedValueOnce(null);
    expect((await catchResponse()).status).toBe(404);
    mocks.openFile.mockResolvedValueOnce(null);
    expect((await catchResponse()).status).toBe(404);
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('answers 503 on a server with no bucket, opening nothing', async () => {
    mocks.handInFilesAvailable.mockReturnValue(false);
    mocks.findFileForDownload.mockResolvedValue({ ...FILE, isOwn: false });
    expect((await catchResponse()).status).toBe(503);
    expect(mocks.openFile).not.toHaveBeenCalled();
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('answers a HEAD with the headers only: no object opened, no VIEW row', async () => {
    mocks.findFileForDownload.mockResolvedValue({ ...FILE, isOwn: false });
    const response = await load('HEAD');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('5');
    expect(mocks.openFile).not.toHaveBeenCalled();
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('cancels the opened body when the VIEW row throws', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    mocks.openFile.mockResolvedValue({ body, length: 5 });
    mocks.findFileForDownload.mockResolvedValue({ ...FILE, isOwn: false });
    mocks.recordView.mockRejectedValueOnce(new Error('audit down'));
    await expect(load()).rejects.toThrow('audit down');
    expect(cancel).toHaveBeenCalledOnce();
  });
});
