"""The example button fills the contract, one amendment and the CSV, and a receipt can be built from it."""
from playwright.sync_api import sync_playwright

results = []
def ok(name, cond):
    results.append((name, cond)); print(('OK ' if cond else 'FAIL ') + name)

with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={'width': 1200, 'height': 900})
    errs = []
    pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.goto('http://localhost:8765/')
    pg.wait_for_selector('text=Load the example')
    pg.get_by_role('button', name='Load the example').click()
    ok('contract filled', pg.get_by_label('Contract id', exact=True).input_value() == 'EXAMPLE-1' and pg.get_by_label('Target value', exact=True).input_value() == '75')
    ok('amendment filled', pg.get_by_label('New target value').input_value() == '72')
    pg.get_by_role('tab', name='3. Outcome data').click()
    ok('csv filled', '2026-11-01,74.5' in pg.get_by_label('CSV text').input_value())
    pg.get_by_role('tab', name='2. Jira evidence').click()
    pg.get_by_label('Linked issue keys').fill('GTOR-51, GTOR-52, GTOR-53')
    pg.get_by_role('tab', name='4. Receipt preview').click()
    pg.get_by_role('button', name='Build receipt preview').click()
    pg.wait_for_selector('text=PREVIEW, NOT SAVED')
    t = pg.inner_text('main')
    ok('example tells the changed-promise story', 'Promise drift' in t and 'Target: 75 to 72' in t)
    ok('verdict cards use plain words', 'Achieved' in t and 'not_achieved' not in t.replace('\"not_achieved\"', ''))
    pg.screenshot(path='s_example.png', full_page=True)
    ok('no page errors', not errs)
    print('page errors:', errs)
    b.close()
