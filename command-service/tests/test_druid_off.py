from types import SimpleNamespace

from command.druid_command import DruidCommand


class FakeConfig:
    values = {"druid.router_host": "http://router", "druid.router_port": "8888",
              "druid.supervisor_endpoint": "indexer/v1/supervisor"}

    def find(self, key):
        return self.values.get(key, "x")


class FakeDb:
    def __init__(self, records):
        self.records = records

    def execute_select_all(self, sql, params):
        return self.records

    def execute_select_one(self, sql, params):
        return ["ds-draft"]

    def execute_delete(self, sql, params):
        pass


class FakeHttp:
    def __init__(self):
        self.calls = []

    def post(self, url, body=None, headers=None):
        self.calls.append(url)
        return SimpleNamespace(status=200)


def _record(olap_enabled):
    config = {"indexing_config": {"olap_store_enabled": olap_enabled}} if olap_enabled is not None else {}
    return {"dataset_type": "event", "type": "druid", "datasource_ref": "orders_events",
            "ingestion_spec": {"type": "kafka"}, "dataset_config": config}


def _run(record):
    http = FakeHttp()
    response = DruidCommand(FakeConfig(), FakeDb([record]), http)._submit_ingestion_task("orders")
    return response, http.calls


def test_druid_on_submits_the_ingestion_spec():
    response, calls = _run(_record(True))
    assert response.status_code == 200
    assert calls == ["http://router:8888/druid/indexer/v1/supervisor"]


def test_druid_off_terminates_the_supervisor_instead_of_submitting():
    response, calls = _run(_record(False))
    assert response.status_code == 200
    assert calls == ["http://router:8888/druid/indexer/v1/supervisor/orders_events/terminate"]


def test_dataset_config_as_json_text_is_read():
    record = _record(False)
    record["dataset_config"] = '{"indexing_config": {"olap_store_enabled": false}}'
    _, calls = _run(record)
    assert calls == ["http://router:8888/druid/indexer/v1/supervisor/orders_events/terminate"]


def test_missing_setting_keeps_submitting_as_before():
    _, calls = _run(_record(None))
    assert calls == ["http://router:8888/druid/indexer/v1/supervisor"]
