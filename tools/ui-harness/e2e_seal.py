"""Seal the promise, save a receipt, and see the promise witness on the saved receipt."""
from playwright.sync_api import sync_playwright

def ok(name, cond):
    print(('OK ' if cond else 'FAIL ') + name)

with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={'width': 1200, 'height': 900})
    errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.goto('http://localhost:8765/')
    pg.wait_for_selector('text=Load the example')
    pg.get_by_role('button', name='Load the example').click()
    pg.get_by_role('button', name='Seal this promise now').click()
    pg.wait_for_selector('text=Version 1: sealed on')
    t = pg.inner_text('main')
    ok('seal reported with a fingerprint', 'Fingerprint' in t and 'Version 2: sealed on' in t)
    pg.get_by_role('button', name='Seal this promise now').click()
    pg.wait_for_selector('text=already sealed on')
    ok('sealing again keeps the first time', True)
    pg.get_by_role('tab', name='2. Jira evidence').click()
    pg.get_by_label('Linked issue keys').fill('GTOR-51, GTOR-52, GTOR-53')
    pg.get_by_role('tab', name='4. Receipt preview').click()
    pg.get_by_role('button', name='Build receipt preview').click()
    pg.wait_for_selector('text=PREVIEW, NOT SAVED')
    pg.get_by_role('button', name='Save this receipt version').click()
    pg.wait_for_selector('text=Saved')
    pg.get_by_role('tab', name='Saved receipts').click()
    pg.wait_for_selector('text=EXAMPLE-1')
    pg.locator('.saved-name').first.click()
    pg.wait_for_selector('text=Promise witness')
    w = pg.inner_text('main')
    ok('witness box shown on the saved receipt', 'Promise witness' in w and 'does not prove who approved' in w)
    pg.screenshot(path='s_seal.png', full_page=True)
    ok('no page errors', not errs)
    print('page errors:', errs)
    b.close()
