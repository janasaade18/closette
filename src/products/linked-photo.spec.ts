import { downloadLinkedPhoto, isPrivateAddress } from './linked-photo';

const PUBLIC = 'https://93.184.216.34/shirt.jpg';

describe('linked photos', () => {
  it('knows private addresses from public ones', () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.22',
      '192.168.1.114',
      '172.20.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      'fd00::1',
      '::ffff:10.0.0.1',
      'nonsense',
    ]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    expect(isPrivateAddress('93.184.216.34')).toBe(false);
    expect(isPrivateAddress('2606:2800:220:1::1')).toBe(false);
  });

  it('never opens a link into this computer or network', async () => {
    const fetcher = jest.fn();
    for (const link of [
      'http://93.184.216.34/a.jpg',
      'https://127.0.0.1/a.jpg',
      'https://[::1]/a.jpg',
      'https://10.0.0.22:3000/a.jpg',
      'https://localhost/a.jpg',
      'file:///etc/passwd',
      'nope',
    ]) {
      await expect(
        downloadLinkedPhoto(link, fetcher as unknown as typeof fetch),
      ).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('checks where a redirect leads before following it', async () => {
    const fetcher = jest.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://192.168.1.1/admin' },
      }),
    );
    await expect(
      downloadLinkedPhoto(PUBLIC, fetcher as unknown as typeof fetch),
    ).rejects.toThrow('public website');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('downloads a public photo and explains a dead link', async () => {
    const works = jest.fn().mockResolvedValue(new Response('photo'));
    const photo = await downloadLinkedPhoto(
      PUBLIC,
      works as unknown as typeof fetch,
    );
    expect(photo.toString()).toBe('photo');
    const gone = jest
      .fn()
      .mockResolvedValue(new Response('no', { status: 404 }));
    await expect(
      downloadLinkedPhoto(PUBLIC, gone as unknown as typeof fetch),
    ).rejects.toThrow('does not work');
  });
});
