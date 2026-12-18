"""Large screenshots go to the scripted model as bounded copies, not the originals."""
from __future__ import annotations

import base64
import random
from io import BytesIO

import pytest
from PIL import Image

import home_files
from fakes import FakeResponses, say
import test_web_e2e_more as web

page = web.page


@pytest.fixture()
def screenshot(tmp_path):
    path = tmp_path / 'shot.png'
    data = random.Random(42).randbytes(1800 * 900 * 3)
    Image.frombytes('RGB', (1800, 900), data).save(path, compress_level=0)
    assert 4_000_000 < path.stat().st_size < 20_000_000
    return path


def sent_image(model):
    part = model.requests[0]['input'][-1]['content'][-1]
    assert part['type'] == 'input_image' and part['image_url'].startswith('data:image/png;base64,')
    data = base64.b64decode(part['image_url'].split(',')[1])
    assert 0 < len(data) <= 4_000_000
    with Image.open(BytesIO(data)) as image:
        image.load()
        w, h = image.size
    assert 0 < w < 1800 and abs(w - 2 * h) <= 1
    return data


@pytest.mark.parametrize('switch', [False, True])
def test_browser_large_image(tmp_path, isolated_home, page, screenshot, switch):
    model = FakeResponses([[say('A screenshot.')]])
    httpd = web.serve(tmp_path, model.url, page)
    try:
        root = page.call('DOM.getDocument')['root']['nodeId']
        node = page.call('DOM.querySelector', {'nodeId': root, 'selector': '#file'})['nodeId']
        page.call('DOM.setFileInputFiles', {'nodeId': node, 'files': [str(screenshot)]})
        page.wait_for('!pendingAttachments().length')
        assert page.eval('view.images.length') == 1
        page.wait_for("document.querySelector('.image-preview img')?.naturalWidth > 0")
        size = page.eval('view.images[0].size')
        assert '→' in page.eval("document.querySelector('.image-preview').title")
        if switch:
            home_files.save_setting('image_max_bytes', 500_000)
            page.eval('ensureSession()')
            page.wait_for('view.state?.image_max_bytes === 500000')
        page.eval('send()')
        page.wait_for("document.body.textContent.includes('A screenshot.')")
        sent = sent_image(model)
        if switch:
            assert len(sent) <= 500_000 < size
        else:
            assert len(sent) == size
        assert not page.exceptions
    finally:
        web.stop(httpd, model)


def test_large_image_errors_and_cancellation(tmp_path, isolated_home, page):
    model = FakeResponses([])
    httpd = web.serve(tmp_path, model.url, page)
    try:
        page.eval("""setInput('Keep this draft');
            attach([new File([new Uint8Array(20000001)], 'huge.png', {type:'image/png'}),
                    new File([new Uint8Array(4000001)], 'broken.png', {type:'image/png'})])""")
        page.wait_for("$('thumbs').querySelectorAll('.bad').length === 2")
        assert '20.0 MB' in page.eval("$('thumbs').textContent")
        page.eval('send()')
        assert not model.requests and page.eval('input.value') == 'Keep this draft'
        page.eval("""$('thumbs').querySelectorAll('.bad button').forEach(button => button.click());
            attach([new File([new Uint8Array(4000001)], 'removed.png', {type:'image/png'})]);
            $('thumbs').querySelector('.reading button').click()""")
        page.eval('imageWork')
        assert page.eval('!view.images.length && !attachmentReads.length')
        assert not page.exceptions
    finally:
        web.stop(httpd, model)


def test_small_attachment_does_not_overtake_large_one(tmp_path, isolated_home, page, screenshot):
    tiny = tmp_path / 'tiny.png'
    Image.new('RGB', (4, 4), 'red').save(tiny)
    model = FakeResponses([])
    httpd = web.serve(tmp_path, model.url, page)
    try:
        root = page.call('DOM.getDocument')['root']['nodeId']
        node = page.call('DOM.querySelector', {'nodeId': root, 'selector': '#file'})['nodeId']
        page.call('DOM.setFileInputFiles', {'nodeId': node, 'files': [str(screenshot), str(tiny)]})
        page.wait_for('!pendingAttachments().length')
        assert page.eval('view.images.map(i => i.name)') == ['shot.png', 'tiny.png']
        assert base64.b64decode(page.eval('view.images[1].data')) == tiny.read_bytes()
        assert not page.exceptions
    finally:
        web.stop(httpd, model)
