"""Check the character limits of the limited fields in APPLICATION.md."""
import re
s = open('APPLICATION.md').read()
limits = {'Project name (max 80)': 80, 'One-liner (max 200)': 200, 'Problem (max 750)': 750, 'Solution (max 750)': 750,
          'Track record (max 500)': 500, 'Where to verify traction (max 300)': 300,
          'Technical roadmap (max 1250, one line per milestone)': 1250, 'Audit or review findings so far (max 500)': 500}
for title, lim in limits.items():
    m = re.search(r'\*\*' + re.escape(title) + r':\*\*\n(.*?)(?=\n\n\*\*|\n\n##|\Z)', s, re.S)
    text = m.group(1).strip()
    print(f"{'OK ' if len(text) <= lim else 'OVER'} {len(text):5d}/{lim}  {title}")
