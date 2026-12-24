# standard imports
import json
import os
import pathlib
import tempfile
import time
from urllib3 import Retry

# lib imports
import cloudscraper
from PIL import Image
import requests
from requests.adapters import HTTPAdapter

# local imports
from src.logger import log

# constants
HTTPS = 'https://'
DEFAULT_TIMEOUT = 30  # seconds
BOT_ISSUE_AUTHOR_LOGINS = frozenset({
    'github-actions[bot]',
    'lizardbyte-bot',
    'renovate[bot]',
})

# setup requests sessions
retry_adapter = HTTPAdapter(max_retries=Retry(total=5, backoff_factor=1))


class TimeoutSession(requests.Session):
    """A requests.Session that applies a default timeout to every request."""

    def request(self, *args, **kwargs):
        kwargs.setdefault('timeout', DEFAULT_TIMEOUT)
        return super().request(*args, **kwargs)


# cloudscraper session
cs = cloudscraper.CloudScraper()  # CloudScraper inherits from requests.Session
cs.mount(HTTPS, retry_adapter)

# requests session
s = TimeoutSession()
s.mount(HTTPS, retry_adapter)


class RateLimitedSession(TimeoutSession):
    """
    A TimeoutSession subclass that implements rate limiting.
    """
    def __init__(self, calls_per_minute=60):
        super().__init__()
        self.calls_per_minute = calls_per_minute
        self.min_interval = 60.0 / calls_per_minute  # seconds between calls
        self.last_call_time = 0

    def request(self, *args, **kwargs):
        # Calculate time since last call
        elapsed = time.time() - self.last_call_time

        # If we need to wait, sleep for the remaining time
        if elapsed < self.min_interval:
            time.sleep(self.min_interval - elapsed)

        # Make the request
        self.last_call_time = time.time()
        return super().request(*args, **kwargs)


# readthedocs rate-limited session (60 authenticated requests per minute)
rtd_s = RateLimitedSession(calls_per_minute=60)
rtd_s.mount(HTTPS, retry_adapter)


def is_bot_issue_author(login: str | None, account_type: str | None = None) -> bool:
    """
    Return whether a GitHub issue author should be grouped with bot-opened issues.
    """
    normalized_login = (login or '').lower()
    normalized_type = (account_type or '').lower()
    return (
        normalized_type == 'bot' or
        normalized_login in BOT_ISSUE_AUTHOR_LOGINS or
        normalized_login.endswith('[bot]')
    )


def debug_print(
        *values: object,
        sep: str | None = ' ',
        end: str | None = '\n',
):
    log.debug(msg=sep.join(map(str, values)))
    if os.getenv('ACTIONS_RUNNER_DEBUG') or os.getenv('ACTIONS_STEP_DEBUG'):
        print(*values, sep=sep, end=end)


def save_image_from_url(file_path: str, file_extension: str, image_url: str, size_x: int = 0, size_y: int = 0):
    """
    Write image data to file. If ``size_x`` and ``size_y`` are both supplied, a resized image will also be saved.

    Parameters
    ----------
    file_path : str
        The file path to save the file at.
    file_extension : str
        The extension of the file name.
    image_url : str
        The image url.
    size_x : int
        The ``x`` dimension to resize the image to. If used, ``size_y`` must also be defined.
    size_y : int
        The ``y`` dimension to resize the image to. If used, ``size_x`` must also be defined.
    """
    debug_print(f'Saving image from {image_url}')
    # determine the directory
    directory = os.path.dirname(file_path)

    pathlib.Path(directory).mkdir(parents=True, exist_ok=True)

    og_img_data = s.get(url=image_url).content

    file_name_with_ext = f'{file_path}.{file_extension}'
    with open(file_name_with_ext, 'wb') as handler:
        handler.write(og_img_data)

    # resize the image
    if size_x and size_y:
        pil_img_data = Image.open(file_name_with_ext)
        resized_img_data = pil_img_data.resize((size_x, size_y))
        resized_img_data.save(fp=f'{file_path}_{size_x}x{size_y}.{file_extension}')


def write_json_files(file_path: str | pathlib.Path, data: any, *, base_dir: str | pathlib.Path, atomic: bool = False):
    """
    Write data to a JSON file inside the dashboard output directory.

    Parameters
    ----------
    file_path : str or pathlib.Path
        The file path to save the file at, excluding the file extension which will be `.json`
    data
        The data to write in the JSON file.
    base_dir : str or pathlib.Path
        The trusted dashboard output directory.
    atomic : bool
        Replace the file only after serialization completes for concurrent readers.

    Raises
    ------
    ValueError
        If the resolved destination is outside the dashboard output directory.
    """
    output_dir = pathlib.Path(base_dir).resolve()
    destination = pathlib.Path(f'{file_path}.json').resolve()
    if output_dir not in destination.parents:
        raise ValueError('JSON destination is outside the dashboard output directory')

    debug_print(f'Writing json file at {file_path}')
    destination.parent.mkdir(parents=True, exist_ok=True)

    if atomic:
        with tempfile.TemporaryDirectory(dir=destination.parent) as staging:
            staged = pathlib.Path(staging) / destination.name
            _write_json(staged, data)
            staged.replace(destination)
    else:
        _write_json(destination, data)


def _write_json(destination: pathlib.Path, data) -> None:
    with destination.open('w') as f:
        json.dump(
            obj=data,
            fp=f,
            indent=4 if os.getenv('ACTIONS_RUNNER_DEBUG') or os.getenv('ACTIONS_STEP_DEBUG') else None,
        )
