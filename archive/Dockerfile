ARG PYTHON_IMAGE=python:3.12-slim
FROM ${PYTHON_IMAGE}
WORKDIR /archive
COPY task_service.py /archive/task_service.py
ENV PORT=8091 TASK_DATA=/data WEWE_DB=/wewe/wewe-rss.db
EXPOSE 8091
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8091/health')"
ENTRYPOINT ["python", "/archive/task_service.py"]
CMD []
